import { validateTarget } from "./pull-request.mjs";

function utcMinute(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/.test(value)) {
    throw new Error("The commissioning window needs UTC times at minute precision");
  }
  const stamp = Date.parse(value);
  if (!Number.isFinite(stamp) || new Date(stamp).toISOString() !== value.replace("Z", ".000Z")) {
    throw new Error("Invalid UTC commissioning date");
  }
  return stamp;
}

// Use the same immutable job ID throughout the approved window, including a
// retry of a delivered tick or a later tick after the first one went missing.
export async function dispatchScheduledInspection(scheduledTime, env, now = Date.now()) {
  if (!env.ONE_OFF_PR_ASSIGNMENT) return null;
  const { opensAt, closesAt, jobId, repo, pr } = JSON.parse(env.ONE_OFF_PR_ASSIGNMENT);
  const opens = utcMinute(opensAt);
  const closes = utcMinute(closesAt);
  if (closes <= opens || closes - opens > 60 * 60_000) throw new Error("Commissioning window must be within one hour");
  if (!Number.isFinite(scheduledTime) || !Number.isFinite(now)) throw new Error("Missing trigger timestamp");
  if (scheduledTime < opens || scheduledTime >= closes || now < opens || now >= closes) return null;

  const job = { jobId, repo, pr };
  const allowed = (env.ALLOWED_GITHUB_REPOSITORIES || "").split(",").map(s => s.trim()).filter(Boolean);
  validateTarget(job, jobId, allowed);
  await env.PR_INSPECTION.createBatch([{ id: jobId, params: job }]);
  const instance = await env.PR_INSPECTION.get(jobId);
  const { status } = await instance.status();
  if (!status || status === "unknown") throw new Error("Scheduled job has no confirmed Workflow instance");
  return { jobId, repo, pr, scheduledTime, observedAt: now, status };
}
