import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Miniflare } from "miniflare";
import { assignment, receipt } from "./fixture.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const config = JSON.parse(await readFile(join(root, "wrangler.jsonc"), "utf8"));
const binding = config.workflows[0];

function platform(directory, job, target, outboundService) {
  return new Miniflare({
    name: config.name, modules: true, modulesRoot: root, scriptPath: join(root, config.main),
    compatibilityDate: config.compatibility_date, cf: false, host: "127.0.0.1",
    workflows: { [binding.binding]: { name: binding.name, className: binding.class_name } },
    durableObjects: { VERDICTS: { className: "VerdictLedger", useSQLite: true } },
    workflowsPersist: join(directory, "workflows"), durableObjectsPersist: join(directory, "objects"),
    bindings: {
      ALLOWED_CLICKUP_TASK_IDS: job.taskId, CLICKUP_PROJECTION_TASK_ID: target,
      CLICKUP_READ_TOKEN: "commissioning-read", CLICKUP_PROJECTION_TOKEN: "commissioning-publish",
    },
    outboundService,
  });
}

async function until(test, label, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await test();
    if (result) return result;
    await delay(150);
  }
  throw new Error("Timed out waiting for " + label);
}

// The caller supplies the ClickUp transport. All Workflow and Durable Object
// code runs in workerd with persistent storage across the two host lifetimes.
export async function runRecovery(job, target, transport, directory) {
  await mkdir(directory, { recursive: true });
  const trace = [];
  let posts = 0, sourceReads = 0, faultInjected = false;
  let hostNumber = 1;
  const outbound = async request => {
    const url = new URL(request.url);
    const source = "/api/v2/task/" + job.taskId + "/comment";
    const dest = "/api/v2/task/" + target + "/comment";
    if (url.origin !== "https://api.clickup.com" || ![source, dest].includes(url.pathname)) {
      throw new Error("Unexpected commissioning destination");
    }
    if (request.method === "GET" && url.pathname === source) sourceReads++;
    if (request.method === "POST") {
      assert.equal(url.pathname, dest);
      assert.equal(++posts, 1, "A second target POST would duplicate an uncertain effect");
    }
    const response = await transport(request);
    trace.push({ host: hostNumber, method: request.method, path: url.pathname, status: response.status });
    if (request.method === "POST" && response.ok && !faultInjected) {
      faultInjected = true;
      return new Response("Simulated acknowledgement loss after target commit", {status: 503});
    }
    return response;
  };
  let mf = platform(directory, job, target, outbound);
  try {
    let env = await mf.getBindings();
    const spec = { id: job.jobId, params: job };
    const first = await env[binding.binding].create(spec);
    await until(async () => {
      if (faultInjected) return true;
      const before = await first.status();
      if (before.status === "errored") throw new Error(JSON.stringify(before.error));
      return false;
    }, "first committed write");
    await mf.dispose();
    hostNumber = 2;
    mf = platform(directory, job, target, outbound);
    env = await mf.getBindings();
    // This is a duplicate delivery. createBatch explicitly skips existing IDs.
    const accepted = await env[binding.binding].createBatch([spec]);
    const instance = await env[binding.binding].get(job.jobId);
    const finished = await until(async () => {
      const s = await instance.status();
      if (s.status === "errored" || s.status === "terminated") throw new Error(JSON.stringify(s));
      return s.status === "complete" ? s : false;
    }, "automatic recovery and final readback");
    assert.equal(finished.output.state, "verified");
    assert.equal(finished.output.projection.taskId, target);
    assert.equal(posts, 1);
    assert.equal(sourceReads, 1, "Restart repeated the completed source scan");
    assert.ok(trace.some(row => row.host === 2 && row.path.includes(target) && row.method === "GET"));
    return { jobId: job.jobId, sourceReads, posts, duplicateBatchItems: accepted.length,
      workflowStatus: finished.status, output: finished.output, trace };
  } finally { await mf.dispose(); }
}

async function fixtureTest() {
  const dir = await mkdtemp(join(tmpdir(), "bm-native-"));
  const job = assignment(), target = "qa-project", comments = [];
  const sourceComment = { id: receipt.id, date: String(Date.parse(receipt.createdAt)), comment_text: "RECEIPT " + job.reference };
  try {
    const evidence = await runRecovery(job, target, async request => {
      if (request.method === "POST") {
        const body = await request.json();
        assert.equal(body.notify_all, false);
        comments.push({ id: "701", date: String(Date.now()), comment_text: body.comment_text });
        return Response.json({ id: "701" });
      }
      return Response.json({ comments: request.url.includes("/" + target + "/") ? comments : [sourceComment] });
    }, dir);
    assert.equal(comments.length, 1);
    assert.equal(evidence.output.projection.commentId, "701");
    console.log(JSON.stringify(evidence, null, 2));
  } finally { await rm(dir, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await fixtureTest();
