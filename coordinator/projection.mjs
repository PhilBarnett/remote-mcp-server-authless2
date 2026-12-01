import { commentPages } from "./receipt.mjs";

export function projectionBody(verdict) {
  if (verdict.kind === "staging-text") {
    const e = verdict.evidence;
    return ["COORDINATOR " + verdict.jobId,
      "Work reference " + verdict.reference, "Verified business outcome " + verdict.state,
      "Checked at " + verdict.checkedAt, "Staging test product " + e.productId + " (draft, hidden)",
      "Plugin Deployment Bridge " + e.bridgeVersion,
      "Original content SHA-256 " + e.originalSha256, "Changed content SHA-256 " + e.changedSha256,
      "Restored content SHA-256 " + e.restoredSha256,
      "The guarded text update and original-content restoration both passed separate source readback.",
      "Runtime Cloudflare Workflows with zero model calls. Owner ChatGPT Work.",
      "WordPress PR 45 remains a separate release-history question. Review current deployment evidence before closing the original task.",
    ].join("\n");
  }
  return [
    "COORDINATOR " + verdict.jobId,
    "Work reference: " + verdict.reference,
    "Source task: " + verdict.taskId,
    "Verified state: " + verdict.state,
    "Next action: " + verdict.next,
    "Source receipts: " + (verdict.receipts.map(r => r.id).join(", ") || "none"),
  ].join("\n");
}

async function locate(taskId, token, body, fetcher) {
  const marker = body.split("\n", 1)[0];
  const ids = new Set();
  for await (const page of commentPages(taskId, token, fetcher)) {
    for (const c of page) {
      if (typeof c.comment_text !== "string" || !c.id) throw new Error("Incomplete projection readback");
      const text = c.comment_text.replace(/\r\n/g, "\n").trimEnd();
      if (text.split("\n", 1)[0] !== marker) continue;
      if (text !== body) throw new Error("Conflicting ClickUp projection for this job");
      ids.add(String(c.id));
    }
  }
  if (ids.size > 1) throw new Error("Multiple ClickUp projections for this job");
  return [...ids][0] ?? null;
}

// The durable reservation outlives a failed response and every Workflow retry.
// A previously claimed operation may reconcile by reading; it cannot POST again.
export async function project(verdict, taskId, token, ledger, step, fetcher = fetch) {
  if (!token || !/^[A-Za-z0-9_-]+$/.test(taskId)) throw new Error("Invalid projection destination");
  const body = projectionBody(verdict);
  const retry = { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" }, timeout: "1 minute" };
  const posted = await step.do("publish-project-state", retry, async () => {
    const existing = await locate(taskId, token, body, fetcher);
    if (existing) return existing;
    if (!await ledger.reserveProjection(verdict.jobId, taskId)) {
      throw new Error("Unconfirmed ClickUp write; reconcile the destination before any further attempt");
    }
    const res = await fetcher("https://api.clickup.com/api/v2/task/" + taskId + "/comment", {
      method: "POST", headers: { Authorization: token, "Content-Type": "application/json" },
      redirect: "manual", body: JSON.stringify({ comment_text: body, notify_all: false }),
    });
    if (!res.ok) throw new Error("Unconfirmed ClickUp write (" + res.status + ")");
    const result = await res.json();
    if (!result.id) throw new Error("Missing ClickUp acknowledgement");
    return String(result.id);
  });
  const commentId = await step.do("verify-project-state", retry, async () => {
    const id = await locate(taskId, token, body, fetcher);
    if (id !== posted) throw new Error("ClickUp projection failed independent readback");
    return id;
  });
  return { ...verdict, projection: { taskId, commentId } };
}
