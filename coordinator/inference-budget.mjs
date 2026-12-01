export const dailyInferenceLimit = 20;

export function initInferenceBudget(sql) {
  sql.exec("CREATE TABLE IF NOT EXISTS inference_budget_calls (day TEXT NOT NULL, job_id TEXT NOT NULL, attempt INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(day, job_id, attempt))");
}

export function reserveDailyInference(sql, jobId, digest, attempt, now = Date.now()) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(jobId) || !/^[0-9a-f]{64}$/.test(digest) ||
      ![1, 2].includes(attempt) || !Number.isFinite(now)) {
    throw new Error("Invalid inference budget reservation");
  }
  const day = new Date(now).toISOString().slice(0, 10);
  const existing = [...sql.exec("SELECT digest FROM inference_budget_calls WHERE day = ? AND job_id = ? AND attempt = ?",
    day, jobId, attempt)][0];
  if (existing) {
    if (existing.digest !== digest) throw new Error("Inference budget identity conflict");
    return true;
  }
  const count = [...sql.exec("SELECT count(*) AS total FROM inference_budget_calls WHERE day = ?", day)][0].total;
  if (count >= dailyInferenceLimit) return false;
  sql.exec("INSERT INTO inference_budget_calls VALUES (?, ?, ?, ?)", day, jobId, attempt, digest);
  return true;
}
