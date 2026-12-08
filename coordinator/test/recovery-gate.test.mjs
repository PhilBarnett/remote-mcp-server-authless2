import test from "node:test";
import assert from "node:assert/strict";
import { recoveryRegistration, pauseAfterVerifiedCheckpoint } from "../recovery-gate.mjs";
import { observationKey } from "../coordinator.mjs";
import { assignment } from "./fixture.mjs";

test("ordinary jobs add no recovery wait", async () => {
  const job = assignment();
  assert.equal(recoveryRegistration(job, job.jobId, {}), null);
  await pauseAfterVerifiedCheckpoint(job, null, {});
});

test("a recovery wait requires an exact operator registration", () => {
  const job = { ...assignment(), recoveryGate: "verified-checkpoint" };
  assert.throws(() => recoveryRegistration(job, job.jobId, {}), /not registered/);
  assert.throws(() => recoveryRegistration(job, "other", {RECOVERY_TEST_JOB_ID:job.jobId}), /not registered/);
});

test("an event for another input cannot release a verified checkpoint", async () => {
  const job = { ...assignment(), recoveryGate: "verified-checkpoint" };
  const registration = recoveryRegistration(job, job.jobId, {RECOVERY_TEST_JOB_ID:job.jobId});
  const step = {waitForEvent:async()=>({payload:{jobId:job.jobId,digest:"wrong"}}),
    do:async(name,config,fn)=>fn()};
  await assert.rejects(pauseAfterVerifiedCheckpoint(job, registration, step), /does not match/);
  step.waitForEvent = async()=>({payload:{jobId:job.jobId,digest:await observationKey(job)}});
  await pauseAfterVerifiedCheckpoint(job, registration, step);
});
