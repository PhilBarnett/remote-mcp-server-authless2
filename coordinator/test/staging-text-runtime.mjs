import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Miniflare } from "miniflare";
import { observationKey } from "../coordinator.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "bm-staging-text-"));
const tick = Math.floor(Date.now() / 60000) * 60000;
const job = { jobId: "fixture-staging-text", kind: "staging-text", taskId: "fixture-business-task" };
const registration = { job, opensAt: new Date(tick - 60000).toISOString(), closesAt: new Date(tick + 600000).toISOString() };
const original = { name: "Coordinator staging text acceptance", status: "draft", description: "", short_description: "" };
let snapshot = { ...original };
let writes = 0;
const comments = [];
const evidence = async () => ({ id: 999, sku: "bm-coordinator-staging-text-acceptance", status: "draft",
  catalog_visibility: "hidden", bridgeVersion: "fixture-1.0.0", content: {
    environment: "staging", host: "staging-online.blindmotion.com.au", product_id: 999, write_performed: false,
    sha256: await observationKey(snapshot), snapshot: { ...snapshot },
  } });

function runtime() {
  return new Miniflare({ cf: false, host: "127.0.0.1", durableObjectsPersist: join(directory, "objects"),
    workflowsPersist: join(directory, "workflows"), workers: [{
      name: "blindmotion-coordinator-staging", modules: true, modulesRoot: root,
      scriptPath: join(root, "cloudflare.mjs"), compatibilityDate: "2026-07-02",
      workflows: { PR_INSPECTION: { name: "blindmotion-pr-inspection-staging", className: "PullRequestInspection" } },
      durableObjects: { VERDICTS: { className: "VerdictLedger", useSQLite: true } },
      bindings: { ALLOWED_BUSINESS_TASK_IDS: job.taskId, SCHEDULED_BUSINESS_ASSIGNMENTS: JSON.stringify([registration]),
        CLICKUP_PROJECTION_TOKEN: "fixture-token" },
      serviceBindings: { BLINDMOTION_STAGING_TEXT: { name: "fixture-staging-text-source", entrypoint: "FixtureText" } },
      outboundService: async request => {
        const url = new URL(request.url);
        assert.equal(url.origin, "https://api.clickup.com");
        assert.equal(url.pathname, "/api/v2/task/" + job.taskId + "/comment");
        if (request.method === "GET") return Response.json({ comments });
        assert.equal(request.method, "POST");
        const body = await request.json();
        comments.push({ id: "fixture-comment", comment_text: body.comment_text });
        return Response.json({ id: "fixture-comment" });
      },
    }, {
      name: "fixture-staging-text-source", modules: true, compatibilityDate: "2026-07-02",
      script: `import {WorkerEntrypoint} from 'cloudflare:workers';
        export class FixtureText extends WorkerEntrypoint {
          async request(action,input) { const r=await fetch('https://fixture.invalid/'+action,{method:'POST',body:JSON.stringify(input??{})}); if(!r.ok) throw Error('Fixture lost acknowledgement'); return r.json(); }
          ensureTarget() { return this.request('inspect'); }
          inspect() { return this.request('inspect'); }
          preview(input) { return this.request('preview',input); }
          apply(input) { return this.request('apply',input); }
        }`,
      outboundService: async request => {
        const action = new URL(request.url).pathname.slice(1), input = await request.json();
        if (action === "inspect") return Response.json(await evidence());
        assert.equal(input.expected_sha256, await observationKey(snapshot));
        if (action === "preview") return Response.json({ before: { ...snapshot }, changes: input.changes,
          plan_sha256: await observationKey(input) });
        assert.equal(action, "apply");
        snapshot = { ...snapshot, ...input.changes };
        writes++;
        // The first write commits, then loses its acknowledgement. The same
        // Workflow step must recover by reading, with no second edit.
        return writes === 1 ? new Response(null, { status: 503 }) : Response.json({ verified: true });
      },
    }] });
}

let instance = runtime();
try {
  let env = await instance.getBindings("blindmotion-coordinator-staging");
  let intake = env.VERDICTS.get(env.VERDICTS.idFromName("scheduled-assignment-intake-staging"));
  await Promise.all([intake.intake(tick), intake.intake(tick)]);
  const deadline = Date.now() + 30000;
  let state;
  do {
    await intake.intake(tick);
    state = await intake.readIntake(job.jobId);
    if (state.state === "verified") break;
    await delay(100);
  } while (Date.now() < deadline);
  const workflow = await env.PR_INSPECTION.get(job.jobId);
  const status = await workflow.status();
  assert.equal(state.state, "verified", JSON.stringify({ state, status }));
  assert.equal(status.output.evidence.restored, true);
  assert.deepEqual(snapshot, original);
  assert.equal(writes, 2);
  assert.equal(comments.length, 1);
  const saved = JSON.parse(JSON.stringify(state));
  await instance.dispose();
  instance = runtime();
  env = await instance.getBindings("blindmotion-coordinator-staging");
  intake = env.VERDICTS.get(env.VERDICTS.idFromName("scheduled-assignment-intake-staging"));
  await intake.intake(tick);
  assert.deepEqual(JSON.parse(JSON.stringify(await intake.readIntake(job.jobId))), saved);
  assert.equal(writes, 2);
  assert.equal(comments.length, 1);
  console.log(JSON.stringify({ runtime: "local workerd with simulated staging/ClickUp APIs", verified: true,
    writes, comments: comments.length, lostAcknowledgementRecovered: true, restartRetainedResult: true }));
} finally {
  await instance.dispose();
  await rm(directory, { recursive: true, force: true });
}
