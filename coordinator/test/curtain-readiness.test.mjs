import assert from "node:assert/strict";
import test from "node:test";
import { observationKey, initLedger, recordVerdict, readVerdict } from "../coordinator.mjs";
import { DatabaseSync } from "node:sqlite";
import { runCurtainReadiness } from "../curtain-readiness.mjs";

const taskId = "14ym01uvycn";
const job = { jobId: "bm-stage6-curtain-readiness-test", kind: "curtain-readiness", taskId };
const env = { ALLOWED_BUSINESS_TASK_IDS: taskId, CLICKUP_READ_TOKEN: "read",
  CLICKUP_PROJECTION_TOKEN: "write" };
const step = { do: (_name, _options, run) => run() };
const pr = { html_url: "https://github.com/PhilBarnett/BmIdempiere/pull/29", number: 29,
  draft: true, merged: false, state: "open", head: { sha: "a".repeat(40) } };

async function fixture(source = [], github = pr, limited = false) {
  const payload = { ...job, intakeDigest: await observationKey(job) };
  const comments = [...source];
  let posts = 0;
  let sourceReads = 0;
  const pauses = [];
  const workflowStep = { do: step.do, sleepUntil: async (name, date) => pauses.push({ name, date }) };
  let reserved = false;
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (query, ...args) => db.prepare(query).all(...args) };
  initLedger(sql);
  const ledger = {
    async record(jobId, digest, verdict) { return recordVerdict(sql, jobId, digest, verdict); },
    async read(jobId) { return readVerdict(sql, jobId); },
    async reserveProjection(jobId) {
    if (!readVerdict(sql, jobId)) throw new Error("Missing verified ledger entry");
    if (reserved) return false;
    reserved = true;
    return true;
  } };
  const sourceEnv = { ...env, BLINDMOTION_READS: { async curtainPullRequest() {
    sourceReads++;
    return { authentication: "github_app_installation", repositoryId: 237606487, checkedAt: new Date().toISOString(),
      status: limited && sourceReads === 1 ? 403 : 200,
      headers: limited && sourceReads === 1 ? { "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60) } : {}, record: github };
  } } };
  const fetcher = async (url, options) => {
    assert.equal(url, "https://api.clickup.com/api/v2/task/" + taskId + "/comment");
    if (options.method !== "POST") return Response.json({ comments });
    posts++;
    comments.unshift({ id: "99", date: "1796150000000", comment_text: JSON.parse(options.body).comment_text });
    return Response.json({ id: "99" });
  };
  return { run: (overrides = {}) => runCurtainReadiness({ ...payload, ...overrides }, job.jobId, sourceEnv, workflowStep, ledger, fetcher),
    get posts() { return posts; }, get sourceReads() { return sourceReads; }, pauses, ledger, comments };
}

test("reads exact evidence and verifies one projection on replay", async () => {
  const f = await fixture([{ id: "12", date: "1796150000000", comment_text: "TestERP curtain QA: Order 9258 failed mapping." }]);
  const result = await f.run();
  assert.deepEqual(result.projection, { taskId, commentId: "99" });
  assert.equal((await f.ledger.read(job.jobId)).result.evidence.pr.draft, true);
  assert.equal(result.evidence.pr.draft, true);
  assert.equal(result.evidence.qa.id, "12");
  assert.match(f.comments[0].comment_text, /9258 failed mapping/);
  assert.deepEqual((await f.run()).projection, result.projection);
  assert.equal(f.posts, 1);
});

test("missing evidence and invalid assignments cannot imply readiness", async () => {
  const f = await fixture();
  await assert.rejects(f.run({ taskId: "unapproved" }), /Invalid registered/);
  await assert.rejects(f.run({ intakeDigest: "wrong" }), /identity mismatch/);
  assert.equal(f.posts, 0);
  assert.equal((await f.run()).evidence.qa, null);
  assert.match(f.comments[0].comment_text, /QA result is missing/);
});

test("wrong GitHub PR stops before projection", async () => {
  const f = await fixture([], { ...pr, number: 30 });
  await assert.rejects(f.run(), /PR identity/);
  assert.equal(f.posts, 0);
});


test("failed durable readback prevents ClickUp projection", async () => {
  const f = await fixture();
  f.ledger.read = async () => ({ digest: "different", result: {} });
  await assert.rejects(f.run(), /durable readback/);
  assert.equal(f.posts, 0);
});

test("rate-limited GitHub read waits durably before the successful read", async () => {
  const f = await fixture([], pr, true);
  const result = await f.run();
  assert.equal(result.state, "verified");
  assert.equal(f.sourceReads, 2);
  assert.equal(f.pauses.length, 1);
  assert.equal(f.pauses[0].name, "curtain-github-rate-limit-reset");
  assert.equal(f.posts, 1);
});

