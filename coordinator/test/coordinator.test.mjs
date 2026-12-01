import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { classify, findReceipts, readReceipts, validate } from "../receipt.mjs";
import { coordinate } from "../coordinator.mjs";
import { assignment, receipt } from "./fixture.mjs";

function evaluate(change = {}, matches = [receipt]) {
  const job = assignment();
  Object.assign(job.scheduler, change);
  validate(job, job.jobId, [job.taskId]);
  return classify(job, matches).state;
}
for (const [state, change, matches] of [
  ["verified", {}, [receipt]],
  ["wrong_target", { result: "Result for another task https://app.clickup.com/t/other?comment=123" }, []],
  ["wrong_run", { resultRunId: "run-2" }, [receipt]],
  ["duplicate_effect", {}, [receipt, { ...receipt, id: "124" }]],
  ["missing_effect", {}, []],
  ["uncorrelated", { result: "TEST-A2 https://app.clickup.com/t/qa123?comment=123" }, [receipt]],
  ["uncorrelated", { result: "TEST-A https://app.clickup.com/t/qa123?comment=1234" }, [receipt]],
  ["conflict", {}, [{ ...receipt, createdAt: "2024-01-01T09:59:59Z" }]],
  ["effect_outside_start_window", { startedAt: "2024-01-01T09:59:59Z" }, [receipt]],
  ["running", { state: "running" }, []],
  ["failed", { state: "failed" }, []],
  ["unknown", { state: "unknown" }, []],
]) test(state + " " + JSON.stringify(change), () => assert.equal(evaluate(change, matches), state));

test("distinguish a verified missing trigger from missing evidence", () => {
  const job = assignment();
  job.scheduler = { state: "no_trigger", observedAt: job.scheduler.observedAt, source: "complete commissioning inventory", inventoryComplete: true };
  validate(job, job.jobId, [job.taskId]);
  assert.equal(classify(job, []).state, "missed_dispatch");
  assert.equal(classify(job, [receipt]).state, "conflict");
  for (const invalid of [false, "false", null]) {
    job.scheduler.inventoryComplete = invalid;
    assert.throws(() => validate(job, job.jobId, [job.taskId]), /complete inventory/);
  }
});

test("reject early snapshots, unauthorized targets and mismatched instance IDs", () => {
  const j = assignment();
  assert.throws(() => validate(j, j.jobId, []), /Unapproved/);
  assert.throws(() => validate(j, "other", [j.taskId]), /instance ID/);
  j.scheduler.observedAt = j.opensAt;
  assert.throws(() => validate(j, j.jobId, [j.taskId]), /after the start window/);
});

test("read all pages and require an exact receipt", async () => {
  const j = assignment(), seen = [];
  const date = String(Date.parse(receipt.createdAt));
  const page = Array.from({ length: 25 }, (_, i) => ({ id: String(500 + i), date, comment_text: "unrelated" }));
  page[0].comment_text = "RECEIPT TEST-A2";
  const row = { id: "123", date, comment_text: "RECEIPT TEST-A\n" };
  const fetcher = async url => {
    seen.push(url);
    return Response.json({ comments: seen.length === 1 ? page : [row] });
  };
  assert.deepEqual(await readReceipts(j, "test", fetcher), [receipt]);
  assert.equal(new URL(seen[1]).searchParams.get("start_id"), "524");
  assert.equal(new URL(seen[1]).searchParams.get("start"), date);
  assert.throws(() => findReceipts(null, j.reference));
  await assert.rejects(() => readReceipts(j, "test", async () => Response.json({ comments: page })), /stalled/);
  await assert.rejects(() => readReceipts(j, "test", async () => new Response("", {status: 503})), /503/);
});

test("wrong ledger readback cannot finish a run", async () => {
  const j = assignment();
  const step = { do: (_k, _opts, fn) => fn() };
  await assert.rejects(() => coordinate(j, j.jobId, [j.taskId], step, {
    readReceipts: () => [receipt], record: (_id, _key, v) => v, read: () => null,
  }), /readback/);
});

function runChild(file, mode) {
  return new Promise((resolve, reject) => {
    const path = fileURLToPath(new URL("./checkpoint-child.mjs", import.meta.url));
    const child = spawn(process.execPath, [path, file, mode], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", x => out += x);
    child.stderr.on("data", x => err += x);
    child.on("error", reject);
    child.on("close", code => resolve({ code, out, err }));
  });
}
test("process dies after commit, two retry processes resume; one target effect", async () => {
  const dir = await mkdtemp(join(tmpdir(), "coordinator-"));
  const file = join(dir, "checkpoints.sqlite");
  try {
    assert.equal((await runChild(file, "crash-after-write")).code, 86);
    const retries = await Promise.all([runChild(file, "resume"), runChild(file, "duplicate")]);
    for (const r of retries) assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(retries[0].out).state, "verified");
    assert.deepEqual(JSON.parse(retries[0].out), JSON.parse(retries[1].out));
    const db = new DatabaseSync(file);
    try {
      for (const [table, n] of [["verdicts", 1], ["reads", 1], ["checkpoints", 3]]) {
        assert.equal(db.prepare("SELECT count(*) AS n FROM " + table).get().n, n);
      }
    } finally { db.close(); }
    const reused = await runChild(file, "reuse-id");
    assert.notEqual(reused.code, 0);
    assert.match(reused.err, /another assignment/);
  } finally { await rm(dir, {recursive: true, force: true}); }
});
