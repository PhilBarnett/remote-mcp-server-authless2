import { observationKey } from "./coordinator.mjs";

// Dispatch POSTs are excluded: retrying an unacknowledged worker call without
// provider-enforced idempotency could create another worker.
const safeSteps = /^(inspect-[0-9a-f]{64}|record-[0-9a-f]{64}|readback-[0-9a-f]{64}|publish-project-state|verify-project-state)$/;

export function initIncidents(sql) {
  sql.exec("CREATE TABLE IF NOT EXISTS incidents (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
}
export function saveIncident(sql, incident) {
  const prior = [...sql.exec("SELECT body FROM incidents WHERE id = ?", incident.id)][0];
  if (prior) {
    const saved = JSON.parse(prior.body);
    if (saved.jobId !== incident.jobId || saved.digest !== incident.digest || saved.step !== incident.step) {
      throw new Error("Incident identity conflict");
    }
  }
  sql.exec("INSERT INTO incidents VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body",
    incident.id, JSON.stringify(incident));
  return incident;
}
export function listIncidents(sql) {
  return [...sql.exec("SELECT body FROM incidents ORDER BY id")].map(row => JSON.parse(row.body));
}

export async function supervisedSteps(job, instanceId, env, step, ledger, notifications = null) {
  const policy = env.RECEIPT_RECOVERY_POLICY || null;
  if (policy && policy !== "operator-event") throw new Error("Unsupported receipt recovery policy");
  if (!policy && !job.failureRecovery) return step;
  if (instanceId !== job.jobId ||
      (job.failureRecovery !== undefined && job.failureRecovery !== "operator-event") ||
      (!policy && env.FAILURE_RECOVERY_JOB_ID !== job.jobId)) {
    throw new Error("Unregistered failure recovery job");
  }
  const digest = await observationKey(job);
  return {
    sleep: (...args) => step.sleep(...args),
    waitForEvent: (...args) => step.waitForEvent(...args),
    async do(name, ...args) {
      if (!safeSteps.test(name)) return step.do(name, ...args);
      const id = await observationKey({ jobId: job.jobId, digest, step: name });
      let lastIncident;
      for (let recovery = 0; recovery <= 2; recovery++) {
        try {
          const result = await step.do(name + (recovery ? `-recovery-${recovery}` : ""), ...args);
          if (lastIncident) {
            await step.do(`close-incident-${id}-${recovery}`, () => ledger.saveIncident({ ...lastIncident, state: "resolved" }));
            if (notifications) {
              try {
                const notification = await notifications.resolve(lastIncident);
                await step.do(`record-alert-resolved-${id}-${recovery}`,
                  () => ledger.saveIncident({ ...lastIncident, state: "resolved", notification }));
              }
              catch { await step.do(`record-alert-resolution-pending-${id}-${recovery}`,
                () => ledger.saveIncident({ ...lastIncident, state: "resolved", notification: { state: "resolution_unconfirmed" } })); }
            }
          }
          return result;
        }
        catch (error) {
          // Do not persist arbitrary exception messages: an upstream error can
          // contain credentials, private response bodies or customer data.
          const http = /^(?:ClickUp comment read failed|Unconfirmed ClickUp write) \((401|403|429|5\d\d)\)$/.exec(error?.message ?? "");
          const incident = { id, jobId: job.jobId, digest, step: name, state: "blocked",
            owner: "ChatGPT Work", failedCycles: recovery + 1,
            attemptsPerCycle: (typeof args[0] === "object" ? args[0].retries?.limit ?? 0 : 0) + 1,
            reasonCode: http ? "http_" + http[1] : "dependency_or_readback_failed",
            reason: "Step exhausted its bounded retries",
            next: name === "publish-project-state"
              ? "Restore access and reconcile the destination; an existing write reservation forbids another POST"
              : "Restore the failed dependency, then authorize resumption of this exact job",
            responseWindow: "24 hours", automaticRedispatch: false };
          lastIncident = incident;
          await step.do(`escalate-${id}-${recovery}`, { retries: { limit: 2, delay: "2 seconds" }, timeout: "1 minute" },
            () => ledger.saveIncident(incident));
          if (notifications) {
            let notification;
            try { notification = await notifications.send(incident); }
            catch { notification = { state: "delivery_unconfirmed", owner: "ChatGPT Work", next: "Restore the alert channel and reconcile its reserved write" }; }
            await step.do(`record-alert-delivery-${id}-${recovery}`, () => ledger.saveIncident({ ...incident, notification }));
            lastIncident = { ...incident, notification };
          }
          if (recovery === 2) throw new Error("Recovery budget exhausted; owned incident remains blocked");
          // Cloudflare's authenticated event sender supplies the operator's
          // decision. A payload boolean is never treated as authorization.
          const event = await step.waitForEvent(`resolve-${id}-${recovery}`, { type: "bm-failure-resume", timeout: "24 hours" });
          const p = event.payload;
          if (p?.jobId !== job.jobId || p.digest !== digest || p.incidentId !== id || p.decision !== "retry") {
            throw new Error("Recovery event does not match the blocked job and incident");
          }
          await step.do(`resolve-incident-${id}-${recovery}`, () => ledger.saveIncident({ ...incident, state: "resuming" }));
        }
      }
    },
  };
}
