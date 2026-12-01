import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { initInferenceBudget, reserveDailyInference, dailyInferenceLimit } from "../inference-budget.mjs";

function setup() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec(query, ...args) {
    const statement = db.prepare(query);
    return statement.columns().length ? statement.all(...args) : (statement.run(...args), []);
  } };
  initInferenceBudget(sql);
  return { db, sql };
}

test("the shared UTC budget admits twenty calls and retains uncertain reservations", () => {
  const h = setup();
  const now = Date.parse("2026-12-01T00:00:01Z");
  try {
    for (let index = 0; index < dailyInferenceLimit; index++) {
      assert.equal(reserveDailyInference(h.sql, "job-" + index, "a".repeat(64), 1, now), true);
    }
    assert.equal(reserveDailyInference(h.sql, "overflow", "a".repeat(64), 1, now), false);
    assert.equal(reserveDailyInference(h.sql, "job-0", "a".repeat(64), 1, now), true);
    assert.throws(() => reserveDailyInference(h.sql, "job-0", "b".repeat(64), 1, now), /identity conflict/);
    assert.equal(reserveDailyInference(h.sql, "overflow", "a".repeat(64), 1, now + 86400000), true);
  } finally { h.db.close(); }
});

test("invalid budget inputs cannot create a reservation", () => {
  const h = setup();
  try {
    for (const args of [["../other", "a".repeat(64), 1], ["job", "bad", 1], ["job", "a".repeat(64), 3]]) {
      assert.throws(() => reserveDailyInference(h.sql, ...args), /Invalid inference/);
    }
  } finally { h.db.close(); }
});
