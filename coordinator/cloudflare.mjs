import { DurableObject, WorkflowEntrypoint, WorkerEntrypoint } from "cloudflare:workers";
import { initClickUp, executeClickUp } from "./clickup-access.mjs";
import { coordinate, initLedger, readVerdict, recordVerdict, observationKey } from "./coordinator.mjs";
import { readReceipts } from "./receipt.mjs";
import { project } from "./projection.mjs";
import { runCurtainReadiness } from "./curtain-readiness.mjs";
import { inspectPullRequest } from "./pull-request.mjs";
import { dispatchScheduledInspection } from "./schedule.mjs";
import { recoveryRegistration, pauseAfterVerifiedCheckpoint } from "./recovery-gate.mjs";
import { inspectWorkspacePullRequest } from "./workspace-agent.mjs";
import { initIncidents, saveIncident, listIncidents, supervisedSteps } from "./supervision.mjs";
import { initInference, pinInference, claimInference, readInference, readInferenceResponse, recordInferenceResponse, completeInference, inspectCloudflarePullRequest, registeredAiAssignment, githubReadbackError, githubRateLimitWait } from "./cloudflare-ai.mjs";
import { initInferenceBudget, reserveDailyInference } from "./inference-budget.mjs";
import { initAlerts, readAlert, claimAlert, notifyIncident, resolveIncidentAlert } from "./notifications.mjs";
import { commissioningRegistration, initCommissioningFaults, claimCommissioningFault, recordLostAcknowledgement, readCommissioningFaults, commissioningAdapters } from "./commissioning-faults.mjs";
import { initHeartbeat, readHeartbeat, claimHeartbeat, pinHeartbeatComment, stageHeartbeat, verifyHeartbeat, publishHeartbeat, canonicalHeartbeatTick, heartbeatFailureCode } from "./heartbeat.mjs";
import { initIntake, readIntake, registerIntake, reserveIntake, recordIntake, dispatchRegisteredAssignments, syncIntakeAlerts } from "./intake.mjs";
import { inspectBusinessSource } from "./business-source.mjs";
import { runStagingText } from "./staging-text.mjs";

export class VerdictLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.healthEnv = env;
    this.healthQueue = Promise.resolve();
    this.intakeQueue = Promise.resolve();
    this.clickupQueue = Promise.resolve();
    initClickUp(this.sql);
    initLedger(this.sql);
    initIncidents(this.sql);
    initInference(this.sql);
    initInferenceBudget(this.sql);
    initAlerts(this.sql);
    initCommissioningFaults(this.sql);
    initHeartbeat(this.sql);
    initIntake(this.sql);
    this.sql.exec("CREATE TABLE IF NOT EXISTS projection_claims (job_id TEXT PRIMARY KEY, destination TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS staging_write_claims (phase TEXT PRIMARY KEY, digest TEXT NOT NULL)");
  }
  record(jobId, digest, verdict) { return recordVerdict(this.sql, jobId, digest, verdict); }
  async clickup(input) {
    const previous = this.clickupQueue; let release;
    this.clickupQueue = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await executeClickUp(input, this.healthEnv, this.sql); }
    finally { release(); }
  }
  read(jobId) { return readVerdict(this.sql, jobId); }
  claimStagingWrite(phase, digest) {
    if (!["apply", "restore"].includes(phase) || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid staging write reservation");
    return [...this.sql.exec("INSERT INTO staging_write_claims VALUES (?, ?) ON CONFLICT(phase) DO NOTHING RETURNING phase", phase, digest)].length === 1;
  }
  saveIncident(incident) { return saveIncident(this.sql, incident); }
  incidents() { return listIncidents(this.sql); }
  pinInference(jobId, digest) { return pinInference(this.sql, jobId, digest); }
  claimInference(attempt) { return claimInference(this.sql, attempt); }
  readInference(attempt) { return readInference(this.sql, attempt); }
  readInferenceResponse(attempt) { return readInferenceResponse(this.sql, attempt); }
  recordInferenceResponse(attempt, raw) { return recordInferenceResponse(this.sql, attempt, raw); }
  completeInference(attempt, result) { return completeInference(this.sql, attempt, result); }
  reserveDailyInference(jobId, digest, attempt) { return reserveDailyInference(this.sql, jobId, digest, attempt); }
  readIntake(jobId) { return readIntake(this.sql, jobId); }
  registerIntake(registration, digest) { return registerIntake(this.sql, registration, digest); }
  reserveIntake(jobId, digest, dispatchedAt) { return reserveIntake(this.sql, jobId, digest, dispatchedAt); }
  recordIntake(jobId, digest, update) { return recordIntake(this.sql, jobId, digest, update); }
  async intake(scheduled) {
    const previous = this.intakeQueue;
    let release;
    this.intakeQueue = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      const outcomes = await dispatchRegisteredAssignments(scheduled, this.healthEnv, this);
      return await syncIntakeAlerts(outcomes, this.healthEnv, this);
    }
    finally { release(); }
  }
  readAlert(id) { return readAlert(this.sql, id); }
  claimAlert(id, taskId, assigneeId, body) { return claimAlert(this.sql, id, taskId, assigneeId, body); }
  claimCommissioningFault(digest, point) { return claimCommissioningFault(this.sql, digest, point); }
  recordLostAcknowledgement(digest, evidence) { return recordLostAcknowledgement(this.sql, digest, evidence); }
  readCommissioningFaults() { return readCommissioningFaults(this.sql); }
  readHeartbeat() { return readHeartbeat(this.sql); }
  claimHeartbeat(body,scheduled) { return claimHeartbeat(this.sql,body,scheduled); }
  pinHeartbeatComment(id) { return pinHeartbeatComment(this.sql,id); }
  stageHeartbeat(id,body,scheduled) { return stageHeartbeat(this.sql,id,body,scheduled); }
  verifyHeartbeat(id,body,scheduled) { return verifyHeartbeat(this.sql,id,body,scheduled); }
  async heartbeat(scheduled) {
    const previous=this.healthQueue;let release;
    this.healthQueue=new Promise(resolve=>{release=resolve;});
    await previous;
    try { return await publishHeartbeat(scheduled,this.healthEnv,this); }
    finally { release(); }
  }
  reserveProjection(jobId, taskId) {
    if (!readVerdict(this.sql, jobId)) throw new Error("Missing verified ledger entry");
    const result = this.sql.exec("INSERT INTO projection_claims VALUES (?, ?) ON CONFLICT(job_id) DO NOTHING RETURNING job_id", jobId, taskId);
    return [...result].length === 1;
  }
}

export class ReceiptVerification extends WorkflowEntrypoint {
  async run(event, step) {
    const commissioning = await commissioningRegistration(event.payload, event.instanceId, this.env);
    const gate = recoveryRegistration(event.payload, event.instanceId, this.env);
    const tasks = (this.env.ALLOWED_CLICKUP_TASK_IDS ?? "").split(",").map(s => s.trim()).filter(Boolean);
    const ledger = this.env.VERDICTS.get(this.env.VERDICTS.idFromName(event.instanceId));
    const faultAdapters = commissioningAdapters(commissioning, ledger);
    // Capture the platform step handle before replacing it with supervision.
    const platformStep = step;
    const notifications = this.env.ALERT_CLICKUP_TASK_ID ? {
      send: incident => notifyIncident(incident, this.env, ledger, platformStep),
      resolve: incident => resolveIncidentAlert(incident, this.env, ledger, platformStep),
    } : null;
    step = await supervisedSteps(event.payload, event.instanceId, this.env, step, ledger, notifications);
    const verdict = await coordinate(event.payload, event.instanceId, tasks, step, {
      readReceipts: job => faultAdapters.read(() => readReceipts(job, this.env.CLICKUP_READ_TOKEN)),
      record: (id, digest, result) => ledger.record(id, digest, result),
      read: id => ledger.read(id),
    });
    await pauseAfterVerifiedCheckpoint(event.payload, gate, step);
    // Keep the destination fixed across local or hosted restarts and config changes.
    const configuredTarget = this.env.CLICKUP_PROJECTION_TASK_ID || null;
    const target = await step.do("pin-projection-destination", async () => configuredTarget);
    if (!target) return verdict;
    if (target !== configuredTarget) throw new Error("Restore the original projection destination before resuming this job");
    const result = await project(verdict, target, this.env.CLICKUP_PROJECTION_TOKEN, ledger, step,
      commissioning ? faultAdapters.fetch : fetch);
    if (!commissioning) return result;
    const faults = await step.do('commissioning-fault-evidence', () => ledger.readCommissioningFaults());
    return { ...result, commissioning: { mode: commissioning.mode, inputDigest: commissioning.digest,
      scope: 'controlled fault injection around actual ClickUp API operations', faults } };
  }
}

export class PullRequestInspection extends WorkflowEntrypoint {
  async run(event, step) {
    if (event.payload.kind === "curtain-readiness") {
      const ledger = this.env.VERDICTS.get(this.env.VERDICTS.idFromName(event.instanceId));
      return runCurtainReadiness(event.payload, event.instanceId, this.env, step, ledger);
    }
    if (event.payload.kind === "staging-text") {
      const ledger = this.env.VERDICTS.get(this.env.VERDICTS.idFromName(event.instanceId));
      return runStagingText(event.payload, event.instanceId, this.env, step, ledger);
    }
    if (event.payload.kind === "business-source") {
      const ledger = this.env.VERDICTS.get(this.env.VERDICTS.idFromName(event.instanceId));
      return inspectBusinessSource(event.payload, event.instanceId, this.env, step, ledger);
    }
    const { jobId, repo, pr } = event.payload;
    const inputDigest = await observationKey({ jobId, repo, pr });
    if (event.payload.intakeDigest !== undefined && event.payload.intakeDigest !== inputDigest) {
      throw new Error("Registered intake digest does not match the worker assignment");
    }
    const result = await this.inspect(event, step);
    return event.payload.intakeDigest === undefined ? result : { ...result, intakeDigest: inputDigest };
  }
  async inspect(event, step) {
    const allowed = (this.env.ALLOWED_GITHUB_REPOSITORIES ?? "").split(",").map(s => s.trim()).filter(Boolean);
    const registeredAi = registeredAiAssignment(event.payload, this.env);
    const worker = async assignment => {
      if (!this.env.PR_WORKER) throw new Error("Configure the bounded read-only PR_WORKER service");
      const res = await this.env.PR_WORKER.fetch("https://internal/inspect-pull-request", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(assignment),
      });
      if (!res.ok) throw new Error("Read-only worker failed (" + res.status + ")");
      return res.json();
    };
    const github = async job => {
      const headers = { "User-Agent": "blindmotion-staging-coordinator", Accept: "application/vnd.github+json" };
      if (this.env.GITHUB_READ_TOKEN && !registeredAi) headers.Authorization = "Bearer " + this.env.GITHUB_READ_TOKEN;
      const res = await fetch("https://api.github.com/repos/" + job.repo + "/pulls/" + job.pr, { headers, redirect: "manual" });
      if (!res.ok) {
        const wait = registeredAi ? githubRateLimitWait(res) : null;
        if (wait) return wait;
        throw githubReadbackError(res);
      }
      return res.json();
    };
    if (registeredAi || this.env.CF_AI_PILOT_JOB_ID) {
      const ledger = this.env.VERDICTS.get(this.env.VERDICTS.idFromName(event.instanceId));
      const budget = registeredAi ? this.env.VERDICTS.get(this.env.VERDICTS.idFromName("cloudflare-ai-budget-staging")) : null;
      return inspectCloudflarePullRequest(event.payload, event.instanceId, allowed, step, this.env, ledger, github, budget);
    }
    if (this.env.WORKSPACE_AGENT_TRIGGER_ID) {
      return inspectWorkspacePullRequest(event.payload, event.instanceId, allowed, step, this.env, github);
    }
    return inspectPullRequest(event.payload, event.instanceId, allowed, step, worker, github);
  }
}

// Named RPC entrypoint; the public fetch handler remains 404 and no new HTTP
// route, credential, assignment, Cron or business Workflow is introduced.
export class CoordinatorClickUpAccess extends WorkerEntrypoint {
  async execute(input) {
    return this.env.VERDICTS.get(this.env.VERDICTS.idFromName('clickup-supervision-access-v1')).clickup(input);
  }
}

export default {
  fetch() { return new Response(null, { status: 404 }); },
  async scheduled(controller, env) {
    if (env.HEARTBEAT_ENABLED === "true") {
      const health=env.VERDICTS.get(env.VERDICTS.idFromName('coordinator-health-staging'));
      try {
        const scheduled=canonicalHeartbeatTick(controller.scheduledTime);
        console.info(JSON.stringify({scheduledInput:controller.scheduledTime,heartbeat:await health.heartbeat(scheduled)}));
      }
      catch(error) { console.error(JSON.stringify({scheduledInput:Number.isFinite(controller.scheduledTime)?controller.scheduledTime:null,heartbeat:{state:'delivery_unconfirmed',condition:heartbeatFailureCode(error),owner:'ChatGPT Work',next:'Reconcile the fixed heartbeat projection and dependency access'}})); }
    }
    if (env.SCHEDULED_PR_ASSIGNMENTS || env.SCHEDULED_BUSINESS_ASSIGNMENTS) {
      const intake = env.VERDICTS.get(env.VERDICTS.idFromName("scheduled-assignment-intake-staging"));
      try {
        const assignments = await intake.intake(controller.scheduledTime);
        console.info(JSON.stringify({ assignments }));
      } catch {
        console.error(JSON.stringify({ assignments: { state: "intake_unverified", owner: "ChatGPT Work",
          next: "Reconcile the stored registration and intake access before dispatching work" } }));
      }
    }
    const result = await dispatchScheduledInspection(controller.scheduledTime, env);
    if (result) console.info(JSON.stringify(result));
  },
};
