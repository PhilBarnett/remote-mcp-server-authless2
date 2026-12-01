import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { validate, findReceipts, classify } from "./receipt.mjs";

const snapshot = JSON.parse(await readFile(new URL("./test/commissioning.json", import.meta.url), "utf8"));
for (const { label, job, expected } of snapshot.cases) {
  validate(job, job.jobId, [job.taskId]);
  const verdict = classify(job, findReceipts(snapshot.comments, job.reference));
  assert.equal(verdict.state, expected, label);
  console.log(JSON.stringify({ label, state: verdict.state, runId: verdict.runId, receipts: verdict.receipts }));
}
