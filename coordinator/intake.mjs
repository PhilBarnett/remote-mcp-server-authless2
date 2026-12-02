import { observationKey } from "./coordinator.mjs";
import { validateTarget } from "./pull-request.mjs";
import { deliverIncidentAlert, resolveIncidentAlertOnce } from "./notifications.mjs";
import { registeredAiAssignment } from "./cloudflare-ai.mjs";
import { businessRegistrations } from "./business-source.mjs";

export function initIntake(sql) {
  sql.exec("CREATE TABLE IF NOT EXISTS scheduled_assignments (job_id TEXT PRIMARY KEY, digest TEXT NOT NULL, body TEXT NOT NULL)");
}

export function readIntake(sql, jobId) {
  const row = [...sql.exec("SELECT body FROM scheduled_assignments WHERE job_id = ?", jobId)][0];
  return row ? JSON.parse(row.body) : null;
}

export function registerIntake(sql, registration, digest) {
  const body = { jobId: registration.job.jobId, digest, registration, state: "registered", dispatchReserved: false,
    owner: "ChatGPT Work", automaticRedispatch: false };
  sql.exec("INSERT INTO scheduled_assignments VALUES (?, ?, ?) ON CONFLICT(job_id) DO NOTHING",
    body.jobId, digest, JSON.stringify(body));
  const stored = readIntake(sql, body.jobId);
  if (stored.digest !== digest) throw new Error("Scheduled assignment identity conflict");
  return stored;
}

export function reserveIntake(sql, jobId, digest, reservedAt) {
  const stored = readIntake(sql, jobId);
  if (!stored || stored.digest !== digest) throw new Error("Scheduled assignment identity conflict");
  if (stored.dispatchReserved || !["registered", "worker_unavailable"].includes(stored.state)) return false;
  const body = { ...stored, dispatchReserved: true, dispatchReservedAt: reservedAt, state: "dispatch_unconfirmed" };
  return [...sql.exec("UPDATE scheduled_assignments SET body = ? WHERE job_id = ? AND body = ? RETURNING job_id",
    JSON.stringify(body), jobId, JSON.stringify(stored))].length === 1;
}

export function recordIntake(sql, jobId, digest, update) {
  const stored = readIntake(sql, jobId);
  if (!stored || stored.digest !== digest) throw new Error("Scheduled assignment identity conflict");
  const body = { ...stored, ...update };
  sql.exec("UPDATE scheduled_assignments SET body = ? WHERE job_id = ?", JSON.stringify(body), jobId);
  return body;
}

function instant(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) ||
      new Date(Date.parse(value)).toISOString().replace(".000Z", "Z") !== value.replace(".000Z", "Z")) {
    throw new Error("Invalid scheduled assignment UTC window");
  }
  return Date.parse(value);
}

export function intakeRegistrations(env) {
  const prRegistrations = JSON.parse(env.SCHEDULED_PR_ASSIGNMENTS || "[]");
  if (!Array.isArray(prRegistrations)) throw new Error("Scheduled assignments must be an array");
  const registrations = [...prRegistrations, ...businessRegistrations(env)];
  const allowed = (env.ALLOWED_GITHUB_REPOSITORIES || "").split(",").map(value => value.trim()).filter(Boolean);
  const ids = new Set();
  for (const registration of registrations) {
    if (!registration || Object.keys(registration).sort().join(",") !== "closesAt,job,opensAt" ||
        !registration.job) {
      throw new Error("Invalid scheduled assignment registration");
    }
    if (prRegistrations.includes(registration)) {
      if (Object.keys(registration.job).sort().join(",") !== "jobId,pr,repo") throw new Error("Invalid scheduled PR assignment");
      validateTarget(registration.job, registration.job.jobId, allowed);
    }
    if (instant(registration.closesAt) <= instant(registration.opensAt)) throw new Error("Invalid scheduled assignment window");
    if (ids.has(registration.job.jobId)) throw new Error("Duplicate scheduled assignment identity");
    ids.add(registration.job.jobId);
  }
  return registrations;
}

async function reconcile(registration, digest, env, ledger, now) {
  const { job } = registration;
  let status;
  try {
    const instance = await env.PR_INSPECTION.get(job.jobId);
    status = await instance.status();
  } catch {
    return ledger.recordIntake(job.jobId, digest, { state: "dispatch_unconfirmed", checkedAt: now,
      next: "Read this exact Workflow instance and its original input before authorizing another dispatch" });
  }
  const observed = { workflowStatus: typeof status.status === "string" ? status.status : "unknown", checkedAt: now };
  if (status.status === "complete") {
    const inputDigest = await observationKey(job);
    const verified = status.output?.intakeDigest === inputDigest && status.output?.jobId === job.jobId &&
      status.output?.state === "verified";
    return ledger.recordIntake(job.jobId, digest, { ...observed, state: verified ? "verified" : "worker_result_unverified",
      workerRuntime: status.output?.runtime ?? null,
      next: verified ? "Review the persisted worker evidence against the original business acceptance criteria"
        : "Reconcile this instance's input, result and worker evidence before accepting completion" });
  }
  const running = ["queued", "running", "waiting", "waitingForPause", "paused"].includes(status.status);
  return ledger.recordIntake(job.jobId, digest, { ...observed, state: running ? "running" : "dispatch_unconfirmed",
    next: running ? "Observe this same Workflow instance until its independently verified result is available"
      : "Inspect this exact Workflow instance and retain its original dispatch reservation" });
}

export async function dispatchRegisteredAssignments(scheduledTime, env, ledger, now = Date.now) {
  const registrations = intakeRegistrations(env);
  const clock = typeof now === "function" ? now : () => now;
  if (!Number.isFinite(scheduledTime) || !Number.isFinite(clock())) throw new Error("Missing scheduled assignment timestamp");
  const outcomes = [];
  for (const registration of registrations) {
    const observedAt = clock();
    const checkedAt = new Date(observedAt).toISOString();
    const { job } = registration;
    const digest = await observationKey(registration);
    const stored = await ledger.registerIntake(registration, digest);
    if (["verified", "missed_dispatch", "worker_result_unverified"].includes(stored.state)) {
      outcomes.push(stored);
      continue;
    }
    if (stored.dispatchReserved) {
      outcomes.push(await reconcile(registration, digest, env, ledger, checkedAt));
      continue;
    }
    const opens = Date.parse(registration.opensAt), closes = Date.parse(registration.closesAt);
    if (observedAt >= closes) {
      outcomes.push(await ledger.recordIntake(job.jobId, digest, { state: "missed_dispatch", checkedAt,
        next: "Review the expired start window and register a new authorized assignment if work is still required" }));
      continue;
    }
    if (observedAt < opens || scheduledTime < opens || scheduledTime >= closes || scheduledTime > observedAt) {
      outcomes.push(stored);
      continue;
    }
    const registeredAi = !["business-source", "curtain-readiness"].includes(job.kind) && registeredAiAssignment(job, env);
    let workerReady = Boolean(env.WORKSPACE_AGENT_TRIGGER_ID || env.PR_WORKER);
    if (job.kind === "curtain-readiness") {
      workerReady = Boolean(env.CLICKUP_SOURCE_TOKEN && env.CLICKUP_PROJECTION_TOKEN && env.GITHUB_READ_TOKEN);
    } else if (job.kind === "staging-text") {
      workerReady = typeof env.BLINDMOTION_STAGING_TEXT?.ensureTarget === "function";
    } else if (job.kind === "business-source") {
      workerReady = typeof env.BLINDMOTION_READS?.[job.method] === "function";
    } else if (registeredAi || env.CF_AI_PILOT_JOB_ID) {
      workerReady = typeof env.AI?.run === "function" &&
        (registeredAi || env.CF_AI_PILOT_JOB_ID === job.jobId);
    }
    if (!workerReady) {
      outcomes.push(await ledger.recordIntake(job.jobId, digest, { state: "worker_unavailable", checkedAt,
        next: "Configure an authorized worker route for this exact assignment before its start window closes" }));
      continue;
    }
    if (!await ledger.reserveIntake(job.jobId, digest, checkedAt)) {
      outcomes.push(await ledger.readIntake(job.jobId));
      continue;
    }
    // Persist the reservation before contacting the Workflow binding. An uncertain
    // reply is reconciled by GET on later ticks, never by issuing another create.
    try {
      const intakeDigest = await observationKey(job);
      const dispatchTime = clock();
      if (dispatchTime < opens) throw new Error("Dispatch clock moved before the authorized window");
      if (dispatchTime >= closes) {
        outcomes.push(await ledger.recordIntake(job.jobId, digest, { state: "missed_dispatch",
          checkedAt: new Date(dispatchTime).toISOString(),
          next: "Reconcile the expired start window before registering further work" }));
        continue;
      }
      await env.PR_INSPECTION.createBatch([{ id: job.jobId, params: { ...job, intakeDigest } }]);
    } catch {
      outcomes.push(await ledger.recordIntake(job.jobId, digest, { state: "dispatch_unconfirmed", checkedAt,
        next: "Reconcile the reserved Workflow instance before authorizing another dispatch" }));
      continue;
    }
    outcomes.push(await reconcile(registration, digest, env, ledger, new Date(clock()).toISOString()));
  }
  return outcomes;
}

export async function syncIntakeAlerts(outcomes, env, ledger, fetcher = fetch) {
  const results = [];
  for (const outcome of outcomes) {
    const attention = ["worker_unavailable", "missed_dispatch", "dispatch_unconfirmed", "worker_result_unverified"].includes(outcome.state);
    if (!attention && outcome.state !== "verified") {
      results.push(outcome);
      continue;
    }
    const step = "scheduled-assignment-intake";
    const id = await observationKey({ jobId: outcome.jobId, digest: outcome.digest, step });
    const incident = { id, jobId: outcome.jobId, digest: outcome.digest, step, owner: "ChatGPT Work",
      attemptsPerCycle: 1, reasonCode: outcome.state };
    if (!attention && !await ledger.readAlert(id)) {
      results.push(outcome);
      continue;
    }
    let notification;
    try {
      notification = attention
        ? await deliverIncidentAlert(incident, env, ledger, fetcher)
        : await resolveIncidentAlertOnce(incident, env, ledger, fetcher);
    } catch {
      notification = { state: "delivery_unconfirmed", owner: "ChatGPT Work",
        next: "Restore the alert channel and reconcile its original reserved comment" };
    }
    results.push(await ledger.recordIntake(outcome.jobId, outcome.digest, { notification }));
  }
  return results;
}
