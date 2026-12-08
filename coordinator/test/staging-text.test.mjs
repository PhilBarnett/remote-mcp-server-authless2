import assert from "node:assert/strict";
import test from "node:test";
import { observationKey } from "../coordinator.mjs";
import { runStagingText } from "../staging-text.mjs";

test("staging writes require the exact registered intake before contacting the source", async () => {
  const job = { jobId: "test-staging-job", kind: "staging-text", taskId: "original-business-task" };
  const digest = await observationKey(job);
  let contacted = false;
  const env = { ALLOWED_BUSINESS_TASK_IDS: job.taskId, CLICKUP_PROJECTION_TOKEN: "fixture",
    BLINDMOTION_STAGING_TEXT: { ensureTarget() { contacted = true; throw Error("Unexpected source call"); } } };
  const step = { do(...args) { return args.at(-1)(); } };
  for (const registry of [[], [{ job: { ...job, taskId: "another-task" } }], [{ job }, { job }]]) {
    await assert.rejects(() => runStagingText({ ...job, intakeDigest: digest }, job.jobId,
      { ...env, SCHEDULED_BUSINESS_ASSIGNMENTS: JSON.stringify(registry) }, step, {}), /not registered/);
  }
  await assert.rejects(() => runStagingText(job, job.jobId, env, step, {}), /digest mismatch/);
  assert.equal(contacted, false);
});
