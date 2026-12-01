import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Miniflare } from "miniflare";
import { pilotModel, pilotRepo } from "../cloudflare-ai.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const config = JSON.parse(await readFile(join(root, "wrangler.jsonc"), "utf8"));
const workflow = config.workflows.find(value => value.binding === "PR_INSPECTION");
const directory = await mkdtemp(join(tmpdir(), "blindmotion-registered-ai-"));
const job = { jobId: "registered-ai-native", repo: pilotRepo, pr: 279 };
const tick = Math.floor(Date.now() / 60000) * 60000;
const registration = { job, opensAt: new Date(tick - 60000).toISOString(), closesAt: new Date(tick + 600000).toISOString() };
const comments = [];
let calls = 0, sourceReads = 0, posts = 0, puts = 0;

function runtime(registered) {
  return new Miniflare({ cf: false, host: "127.0.0.1", durableObjectsPersist: join(directory, "objects"),
    workflowsPersist: join(directory, "workflows"), workers: [{
      name: config.name, modules: true, modulesRoot: root, scriptPath: join(root, config.main),
      compatibilityDate: config.compatibility_date,
      workflows: { [workflow.binding]: { name: workflow.name, className: workflow.class_name } },
      durableObjects: { VERDICTS: { className: "VerdictLedger", useSQLite: true } },
      bindings: { ALLOWED_GITHUB_REPOSITORIES: pilotRepo, SCHEDULED_PR_ASSIGNMENTS: JSON.stringify([registration]),
        CF_AI_REGISTERED_PR_ASSIGNMENTS: JSON.stringify(registered ? [job] : []),
        GITHUB_READ_TOKEN: "fixture-token-that-must-not-reach-public-source", ALERT_CLICKUP_TASK_ID: "14ym01uz1g4",
        CLICKUP_ALERT_TOKEN: "fixture-alert" },
      serviceBindings: { AI: { name: "fixture-model", entrypoint: "FixtureAI" } },
      outboundService: async request => {
        if (new URL(request.url).origin === "https://api.github.com") {
          assert.equal(request.url, `https://api.github.com/repos/${pilotRepo}/pulls/279`);
          assert.equal(request.headers.get("Authorization"), null);
          sourceReads++;
          if (sourceReads === 1) return new Response(null, { status: 403, headers: {
            'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 2)
          } });
          return Response.json({ number: 279, html_url: `https://github.com/${pilotRepo}/pull/279`, merged: true,
            merge_commit_sha: "d".repeat(40), merged_at: "2026-01-01T00:00:00Z", body: "Excluded source prose" });
        }
        assert.equal(new URL(request.url).origin, "https://api.clickup.com");
        if (request.method === "POST") {
          posts++;
          const body = await request.json();
          comments.push({ id: "9902", date: String(Date.now()), comment_text: body.comment_text,
            assignee: { id: body.assignee }, resolved: false });
          return Response.json({ id: "9902" });
        }
        if (request.method === "PUT") {
          puts++;
          comments[0].resolved = (await request.json()).resolved;
          return Response.json({});
        }
        return Response.json({ comments });
      },
    }, {
      name: "fixture-model", modules: true, compatibilityDate: config.compatibility_date,
      script: `import {WorkerEntrypoint} from 'cloudflare:workers'; export class FixtureAI extends WorkerEntrypoint {
        async run(model,input) { return (await fetch('https://fixture.invalid/infer',{method:'POST',body:JSON.stringify({model,input})})).json(); }
      }`,
      outboundService: async request => {
        calls++;
        const { model, input } = await request.json();
        assert.equal(model, pilotModel);
        assert.equal(input.max_completion_tokens, 512);
        assert.equal(input.tools, undefined);
        const { assignment, source } = JSON.parse(input.messages[1].content);
        assert.equal(source.body, undefined);
        return Response.json({ id: "fixture-registered-completion", model, created: 1767225600,
          choices: [{ message: { content: JSON.stringify({ ...assignment, url: source.html_url,
            merged: source.merged, mergeCommit: source.merge_commit_sha }) } }],
          usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 } });
      },
    }] });
}

let instance = runtime(false);
try {
  let env = await instance.getBindings(config.name);
  let ledger = env.VERDICTS.get(env.VERDICTS.idFromName("scheduled-assignment-intake-staging"));
  await ledger.intake(tick);
  assert.equal((await ledger.readIntake(job.jobId)).state, "worker_unavailable");
  assert.equal(posts, 1);
  assert.equal(calls, 0);
  assert.equal(comments[0].resolved, false);
  await instance.dispose();

  instance = runtime(true);
  env = await instance.getBindings(config.name);
  ledger = env.VERDICTS.get(env.VERDICTS.idFromName("scheduled-assignment-intake-staging"));
  const service = await instance.getWorker(config.name);
  await Promise.all([service.scheduled({ scheduledTime: new Date(tick), cron: "*/15 * * * *" }),
    service.scheduled({ scheduledTime: new Date(tick), cron: "*/15 * * * *" })]);
  const waitDeadline = Date.now() + 5000;
  while (sourceReads === 0 && Date.now() < waitDeadline) await delay(50);
  assert.equal(sourceReads, 1);
  assert.equal(calls, 0);
  const pendingWorkflow = await env.PR_INSPECTION.get(job.jobId);
  await pendingWorkflow.pause();
  const pauseDeadline = Date.now() + 5000;
  while ((await pendingWorkflow.status()).status !== 'paused' && Date.now() < pauseDeadline) await delay(50);
  assert.equal((await pendingWorkflow.status()).status, 'paused');
  await instance.dispose();
  instance = runtime(true);
  env = await instance.getBindings(config.name);
  ledger = env.VERDICTS.get(env.VERDICTS.idFromName("scheduled-assignment-intake-staging"));
  const resumedWorkflow = await env.PR_INSPECTION.get(job.jobId);
  assert.equal((await resumedWorkflow.status()).status, 'paused');
  await resumedWorkflow.resume();
  const deadline = Date.now() + 20000;
  let outcome;
  do {
    await ledger.intake(tick);
    outcome = await ledger.readIntake(job.jobId);
    if (outcome.state === "verified") break;
    await delay(100);
  } while (Date.now() < deadline);
  assert.equal(outcome.state, "verified", JSON.stringify(outcome));
  assert.equal(outcome.workerRuntime.completionId, "fixture-registered-completion");
  assert.equal(calls, 1);
  assert.equal(sourceReads, 3);
  assert.equal(posts, 1);
  assert.equal(puts, 1);
  assert.equal(comments[0].resolved, true);
  const saved = JSON.parse(JSON.stringify(outcome));
  await instance.dispose();

  instance = runtime(true);
  env = await instance.getBindings(config.name);
  ledger = env.VERDICTS.get(env.VERDICTS.idFromName("scheduled-assignment-intake-staging"));
  await ledger.intake(tick);
  assert.deepEqual(JSON.parse(JSON.stringify(await ledger.readIntake(job.jobId))), saved);
  assert.equal(calls, 1);
  const budget = env.VERDICTS.get(env.VERDICTS.idFromName("cloudflare-ai-budget-staging"));
  const reservations = await Promise.all(Array.from({ length: 20 }, (_, index) =>
    budget.reserveDailyInference("extra-" + index, "b".repeat(64), 1)));
  assert.equal(reservations.filter(Boolean).length, 19);
  console.log(JSON.stringify({ environment: "local workerd Cron, Workflow, persistent SQLite and simulated model/GitHub/ClickUp",
    modelCalls: calls, sourceReadsIncludingRateLimit: sourceReads, sourceResetCheckpointRetainedAcrossPauseRestartResume: true, assignedAlertPosts: posts,
    originalAlertResolved: comments[0].resolved, resolutionUpdates: puts, additionalDailyReservations: 19,
    nextReservationRejected: true, result: saved }, null, 2));
} finally {
  await instance.dispose();
  await rm(directory, { recursive: true, force: true });
}
