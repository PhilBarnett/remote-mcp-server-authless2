import assert from "node:assert/strict";
import test from "node:test";
import { dispatchScheduledInspection } from "../schedule.mjs";

const job = { jobId: "hosted-one", repo: "Example/project", pr: 279 };
const opensAt = "2026-11-26T02:00:00Z";
const closesAt = "2026-11-26T02:05:00Z";
const opens = Date.parse(opensAt), closes = Date.parse(closesAt);
function config(changes = {}) {
  const submissions = [];
  return {
    submissions, ONE_OFF_PR_ASSIGNMENT: JSON.stringify({ ...job, opensAt, closesAt, ...changes }),
    ALLOWED_GITHUB_REPOSITORIES: job.repo,
    PR_INSPECTION: {
      async createBatch(batch) { submissions.push(batch); },
      async get(id) { assert.equal(id,job.jobId); return { status: async () => ({ status: "queued" }) }; }
    }
  };
}
test("disabled, early, expired and stale deliveries cannot dispatch", async () => {
  assert.equal(await dispatchScheduledInspection(opens, {}, opens), null);
  const env = config();
  for (const [tick, now] of [[opens-1, opens], [opens, opens-1], [closes, closes], [opens, closes]]) {
    assert.equal(await dispatchScheduledInspection(tick, env, now), null);
  }
  assert.deepEqual(env.submissions, []);
});
test("subsequent delivery uses the exact assigned instance and verifies it exists", async () => {
  const env = config();
  for (const tick of [opens, opens, opens+60000]) {
    const seen = await dispatchScheduledInspection(tick, env, tick+1000);
    assert.equal(seen.jobId, job.jobId);
    assert.equal(seen.status, "queued");
    assert.deepEqual(env.submissions.at(-1), [{ id: job.jobId, params: job }]);
  }
});
test("rejects unauthorized or malformed registrations before issuing a job", async () => {
  for (const overrides of [{repo:"Example/other"}, {pr:0}, {closesAt:opensAt}, {closesAt:"2026-11-29T02:05:00Z"}, {opensAt:"2026-02-30T02:00:00Z"}]) {
    const env=config(overrides);
    await assert.rejects(dispatchScheduledInspection(opens, env, opens));
    assert.equal(env.submissions.length,0);
  }
});
test("failed instance readback stays visible to the scheduler", async () => {
  const env = config();
  env.PR_INSPECTION.get = async () => ({status: async () => ({status:"unknown"})});
  await assert.rejects(dispatchScheduledInspection(opens, env, opens), /no confirmed/);
});
