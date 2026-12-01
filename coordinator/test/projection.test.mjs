import test from "node:test";
import assert from "node:assert/strict";
import { project, projectionBody } from "../projection.mjs";
import { assignment, receipt } from "./fixture.mjs";
import { classify } from "../receipt.mjs";

const verdict = classify(assignment(), [receipt]);
const step = { do: (_name, _options, work) => work() };
const dest = "qa-project";
const expected = projectionBody(verdict);

test("an uncertain write with an empty destination never authorizes a second POST", async () => {
  let claimed = false, writes = 0;
  const ledger = { reserveProjection() { if (claimed) return false; claimed = true; return true; } };
  const send = async (_url, options) => {
    if (options.method === "POST") { writes++; return new Response(null, {status: 503}); }
    return Response.json({ comments: [] });
  };
  await assert.rejects(() => project(verdict, dest, "test", ledger, step, send), /Unconfirmed/);
  await assert.rejects(() => project(verdict, dest, "test", ledger, step, send), /reconcile/);
  assert.equal(writes, 1);
});

test("readback of multiple receipts, changed content or a different comment ID fails", async () => {
  const ledger = { reserveProjection() { throw new Error("Unexpected new claim"); } };
  for (const [rows, message] of [
    [[{id:"1", comment_text:expected}, {id:"2", comment_text:expected}], /Multiple/],
    [[{id:"1", comment_text:expected + " altered"}], /Conflicting/],
  ]) {
    await assert.rejects(() => project(verdict, dest, "test", ledger, step, async () => Response.json({ comments: rows })), message);
  }
  let reads = 0;
  await assert.rejects(() => project(verdict, dest, "test", ledger, step, async () =>
    Response.json({ comments: [{id: String(++reads), comment_text:expected}] })), /independent readback/);
});
