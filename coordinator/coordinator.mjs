import { classify, validate } from "./receipt.mjs";

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  }
  return value;
}

export async function observationKey(job) {
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(job)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export async function coordinate(job, instanceId, allowedTasks, step, adapters) {
  validate(job, instanceId, allowedTasks);
  const key = await observationKey(job);
  // Include the input digest in every checkpoint to avoid accepting cached work
  // under another assignment if an adapter receives the same ID twice.
  const retry = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" };
  const result = await step.do("inspect-" + key, retry, async () => {
    const receipts = await adapters.readReceipts(job);
    return { ...classify(job, receipts), targetReadAt: new Date().toISOString() };
  });
  const committed = await step.do("record-" + key, retry, () => adapters.record(job.jobId, key, result));
  return step.do("readback-" + key, retry, async () => {
    const stored = await adapters.read(job.jobId);
    if (stored?.digest !== key || JSON.stringify(stored.result) !== JSON.stringify(committed)) {
      throw new Error("Persisted verdict failed readback");
    }
    return stored.result;
  });
}

// sql has the Durable Object SQL interface. One insert is the durable target
// effect. A replay checks the original input and returns the committed result.
export function initLedger(sql) {
  sql.exec("CREATE TABLE IF NOT EXISTS verdicts (job_id TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL)");
}

export function readVerdict(sql, jobId) {
  const row = [...sql.exec("SELECT digest, result FROM verdicts WHERE job_id = ?", jobId)][0];
  return row ? { digest: row.digest, result: JSON.parse(row.result) } : null;
}

export function recordVerdict(sql, jobId, digest, result) {
  sql.exec("INSERT INTO verdicts(job_id, digest, result) VALUES (?, ?, ?) ON CONFLICT(job_id) DO NOTHING", jobId, digest, JSON.stringify(result));
  const saved = readVerdict(sql, jobId);
  if (saved.digest !== digest) throw new Error("Observation ID already belongs to another assignment");
  return saved.result;
}
