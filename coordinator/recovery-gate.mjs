import { observationKey } from "./coordinator.mjs";

// Opt-in commissioning hook. No public endpoint or business approval is added.
export function recoveryRegistration(job, instanceId, env) {
  if (job?.recoveryGate === undefined) return null;
  if (job.recoveryGate !== "verified-checkpoint" || job.jobId !== instanceId ||
      env.RECOVERY_TEST_JOB_ID !== job.jobId) {
    throw new Error("Recovery gate is not registered for this exact job");
  }
  return { jobId: job.jobId, gate: "verified-checkpoint" };
}

export async function pauseAfterVerifiedCheckpoint(job, registration, step) {
  if (!registration) return;
  const digest = await observationKey(job);
  const resumed = await step.waitForEvent("resume-after-verified-checkpoint", {
    type: "bm-stage3-resume", timeout: "30 minutes",
  });
  await step.do("verify-recovery-resume", {
    retries: { limit: 0, delay: "1 second" }, timeout: "10 seconds",
  }, async () => {
    if (resumed.payload?.jobId !== registration.jobId || resumed.payload?.digest !== digest) {
      throw new Error("Resume event does not match the verified job and input digest");
    }
    return { jobId: registration.jobId, digest };
  });
}
