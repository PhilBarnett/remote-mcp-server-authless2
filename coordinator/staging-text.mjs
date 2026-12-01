import { observationKey } from "./coordinator.mjs";
import { project } from "./projection.mjs";

const retry = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function validateStagingTextJob(job, instanceId, env) {
  const allowed = (env.ALLOWED_BUSINESS_TASK_IDS || "").split(",").map(s => s.trim()).filter(Boolean);
  if (!job || Object.keys(job).sort().join(",") !== "jobId,kind,taskId" ||
      job.kind !== "staging-text" || job.jobId !== instanceId ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(job.jobId) || typeof job.taskId !== "string" ||
      !/^[A-Za-z0-9_-]+$/.test(job.taskId) || !allowed.includes(job.taskId)) {
    throw new Error("Invalid registered staging text assignment");
  }
  return job;
}

function validateTarget(value) {
  if (!Number.isSafeInteger(value?.id) || value.id < 1 ||
      value.sku !== "bm-coordinator-staging-text-acceptance" || value.status !== "draft" ||
      value.catalog_visibility !== "hidden" || value.content?.environment !== "staging" ||
      value.content.host !== "staging-online.blindmotion.com.au" || value.content.product_id !== value.id ||
      value.content.write_performed !== false || !/^[a-f0-9]{64}$/.test(value.content.sha256) ||
      value.content.snapshot?.name !== "Coordinator staging text acceptance" ||
      value.content.snapshot.status !== "draft" || typeof value.content.snapshot.description !== "string" ||
      typeof value.content.snapshot.short_description !== "string" || typeof value.bridgeVersion !== "string") {
    throw new Error("Staging test target evidence is incomplete");
  }
  return value;
}

export async function runStagingText(payload, instanceId, env, step, ledger) {
  const { intakeDigest, ...job } = payload;
  validateStagingTextJob(job, instanceId, env);
  if (!env.BLINDMOTION_STAGING_TEXT || !env.CLICKUP_PROJECTION_TOKEN) {
    throw new Error("Staging text worker dependency is unavailable");
  }
  const digest = await observationKey(job);
  if (intakeDigest !== digest) throw new Error("Staging intake digest mismatch");
  const registrations = JSON.parse(env.SCHEDULED_BUSINESS_ASSIGNMENTS || "[]");
  if (!Array.isArray(registrations)) throw new Error("Invalid business assignment registry");
  const matching = registrations.filter(entry => entry?.job?.jobId === job.jobId);
  if (matching.length !== 1 || await observationKey(matching[0].job) !== digest) {
    throw new Error("Staging business assignment is not registered");
  }
  const source = env.BLINDMOTION_STAGING_TEXT;
  const before = await step.do("pin-staging-test-target", retry, async () => validateTarget(await source.ensureTarget()));
  const marker = "<p>Staging coordinator acceptance " + job.jobId + ".</p>";
  const changedSnapshot = { ...before.content.snapshot, short_description: marker };

  async function edit(phase, expectedBefore, desiredSnapshot) {
    return step.do("staging-text-" + phase, retry, async () => {
      const current = validateTarget(await source.inspect());
      if (current.id !== before.id) throw new Error("Staging test target changed");
      if (same(current.content.snapshot, desiredSnapshot)) return current;
      if (!same(current.content.snapshot, expectedBefore)) throw new Error("Staging test content changed concurrently");
      const changes = { short_description: desiredSnapshot.short_description };
      const preview = await source.preview({ expected_sha256: current.content.sha256, changes });
      if (!same(preview.before, expectedBefore) || !same(preview.changes, changes) ||
          !/^[a-f0-9]{64}$/.test(preview.plan_sha256)) throw new Error("Staging text preview differs from registered edit");
      if (!await ledger.claimStagingWrite(phase, digest)) {
        throw new Error("Unconfirmed staging text write; reconcile the existing operation before retry");
      }
      await source.apply({ expected_sha256: current.content.sha256, plan_sha256: preview.plan_sha256, changes });
      const verified = validateTarget(await source.inspect());
      if (verified.id !== before.id || !same(verified.content.snapshot, desiredSnapshot)) {
        throw new Error("Staging text write failed independent readback");
      }
      return verified;
    });
  }

  const changed = await edit("apply", before.content.snapshot, changedSnapshot);
  const restored = await edit("restore", changedSnapshot, before.content.snapshot);
  if (restored.content.sha256 !== before.content.sha256) throw new Error("Original staging content hash was not restored");
  const result = await step.do("record-staging-text-outcome", retry, async () => {
    const verdict = {
      jobId: job.jobId, kind: job.kind, taskId: job.taskId, reference: "BM-S6-ACCEPTANCE-01-A",
      state: "verified", next: "Review the independent staging evidence on the original business task",
      receipts: [], runtime: { type: "cloudflare_workflows", modelCalls: 0 },
      checkedAt: new Date().toISOString(),
      evidence: { productId: before.id, sku: before.sku, status: restored.status,
        catalogVisibility: restored.catalog_visibility, bridgeVersion: restored.bridgeVersion,
        originalSha256: before.content.sha256, changedSha256: changed.content.sha256,
        restoredSha256: restored.content.sha256, restored: true },
    };
    await ledger.record(job.jobId, digest, verdict);
    const stored = await ledger.read(job.jobId);
    if (stored?.digest !== digest || !same(stored.result, verdict)) throw new Error("Staging outcome failed durable readback");
    return stored.result;
  });
  const projected = await project(result, job.taskId, env.CLICKUP_PROJECTION_TOKEN, ledger, step);
  return { ...projected, intakeDigest: digest };
}
