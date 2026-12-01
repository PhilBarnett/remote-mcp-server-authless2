// The trusted dispatcher supplies an immutable scheduler snapshot for one observation.
// Only compact IDs and timestamps from the target enter the Workflow checkpoint.
function instant(value) {
  if (typeof value !== "string" || !/(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new Error("Expected an ISO timestamp with a timezone");
  }
  return Date.parse(value);
}

export function validate(job, instanceId, allowedTasks) {
  if (!job || !/^[A-Za-z0-9_-]{1,100}$/.test(job.jobId ?? "") || job.jobId !== instanceId) {
    throw new Error("Workflow instance ID must match the assigned observation");
  }
  if (!allowedTasks.includes(job.taskId) || !/^[a-zA-Z0-9_-]+$/.test(job.taskId)) {
    throw new Error("Unapproved ClickUp task");
  }
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(job.reference ?? "")) throw new Error("Invalid work reference");
  const opens = instant(job.opensAt);
  const due = instant(job.startDeadline);
  const observed = instant(job.scheduler?.observedAt);
  if (due < opens || observed < due || observed > Date.now()) throw new Error("Provide a scheduler snapshot taken after the start window");
  const s = job.scheduler;
  if (typeof s.source !== "string" || !s.source.trim()) throw new Error("Missing scheduler evidence source");
  if (!["completed", "running", "failed", "no_trigger", "unknown"].includes(s.state)) throw new Error("Unknown scheduler status");
  if (s.state === "no_trigger" && (s.inventoryComplete !== true || s.runId || s.startedAt)) {
    throw new Error("A missing trigger requires a complete inventory and no recorded start");
  }
  if (["completed", "running", "failed"].includes(s.state)) {
    const start = instant(s.startedAt);
    if (!s.runId || start > observed) throw new Error("Invalid run evidence");
    if (s.state === "completed") {
      const end = instant(s.completedAt);
      if (end < start || end > observed || typeof s.result !== "string") throw new Error("Invalid completion evidence");
    }
  }
}

export function findReceipts(comments, reference) {
  if (!Array.isArray(comments)) throw new Error("Incomplete comment response");
  const receipts = [];
  for (const c of comments) {
    if (typeof c.comment_text !== "string" || !c.id || !/^\d+$/.test(String(c.date))) {
      throw new Error("Incomplete comment record");
    }
    if (c.comment_text.replace(/\r?\n$/, "") === "RECEIPT " + reference) {
      receipts.push({ id: String(c.id), createdAt: new Date(Number(c.date)).toISOString() });
    }
  }
  return receipts;
}

export async function* commentPages(taskId, token, fetcher = fetch) {
  if (!token) throw new Error("Missing ClickUp read credential");
  if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) throw new Error("Invalid ClickUp task ID");
  const url = new URL("https://api.clickup.com/api/v2/task/" + taskId + "/comment");
  const cursors = new Set();
  for (;;) {
    const response = await fetcher(url.toString(), { headers: { Authorization: token }, redirect: "manual" });
    if (!response.ok) throw new Error("ClickUp comment read failed (" + response.status + ")");
    const { comments } = await response.json();
    if (!Array.isArray(comments)) throw new Error("Incomplete ClickUp comment response");
    yield comments;
    if (comments.length < 25) return;
    const last = comments.at(-1);
    const cursor = last.date + ":" + last.id;
    if (cursors.has(cursor)) throw new Error("ClickUp pagination stalled");
    cursors.add(cursor);
    url.searchParams.set("start", String(last.date));
    url.searchParams.set("start_id", String(last.id));
  }
}

export async function readReceipts(job, token, fetcher = fetch) {
  const receipts = new Map();
  for await (const comments of commentPages(job.taskId, token, fetcher)) {
    for (const item of findReceipts(comments, job.reference)) receipts.set(item.id, item);
  }
  return [...receipts.values()];
}

export function classify(job, receipts) {
  const s = job.scheduler;
  const verdict = (state, next) => ({
    jobId: job.jobId, taskId: job.taskId, reference: job.reference, state, next,
    source: s.source, runId: s.runId ?? null, observedAt: s.observedAt, receipts,
  });
  if (receipts.length > 1) return verdict("duplicate_effect", "Reconcile target comment IDs");
  if (s.state === "unknown") return verdict("unknown", "Obtain authoritative scheduler evidence");
  if (s.state === "no_trigger") return receipts.length
    ? verdict("conflict", "Investigate an effect without a recorded trigger")
    : verdict("missed_dispatch", "Investigate dispatch before authorizing another attempt");
  if (s.state !== "completed") return verdict(s.state, "Recheck the run and target before replay");
  if (s.resultRunId !== s.runId) return verdict("wrong_run", "Reconcile the scheduler result with its run");
  const links = Array.from(s.result.matchAll(/https:\/\/app\.clickup\.com\/t\/([a-zA-Z0-9_-]+)\?comment=([a-zA-Z0-9_-]+)(?=$|[\s)\]>.,])/g));
  if (links.length && !links.some(m => m[1] === job.taskId)) {
    return verdict("wrong_target", "Route the reported result to review and verify the assigned task");
  }
  if (!receipts.length) return verdict("missing_effect", "Check the destination and reconcile before retry");
  const receipt = receipts[0];
  const refTokens = s.result.match(/[A-Za-z0-9_-]+/g) ?? [];
  if (!refTokens.includes(job.reference) || !links.some(m => m[1] === job.taskId && m[2] === receipt.id)) {
    return verdict("uncorrelated", "Check the exact work reference, task and comment ID");
  }
  const start = instant(s.startedAt);
  const written = instant(receipt.createdAt);
  if (written < start || written > instant(s.completedAt)) return verdict("conflict", "Reconcile the receipt timestamp with the attempt");
  if (start < instant(job.opensAt) || start > instant(job.startDeadline)) {
    return verdict("effect_outside_start_window", "Record the effect and investigate the dispatch timing");
  }
  return verdict("verified", "Advance the verified step");
}
