import test from "node:test";
import assert from "node:assert/strict";
import { observationKey } from "../coordinator.mjs";
import { validateBusinessAssignment, collectBusinessSnapshot, inspectBusinessSource } from "../business-source.mjs";
import { intakeRegistrations, dispatchRegisteredAssignments } from "../intake.mjs";

const job = { jobId: "business-fixture-01", kind: "business-source", taskId: "original-task", method: "products",
  query: { site: "equinox", status: "publish", limit: 1 }, maxPages: 3 };
const registration = { job, opensAt: "2026-12-01T07:00:00.000Z", closesAt: "2026-12-01T08:00:00.000Z" };
const environment = () => ({ ALLOWED_BUSINESS_TASK_IDS: job.taskId, SCHEDULED_BUSINESS_ASSIGNMENTS: JSON.stringify([registration]) });
const product = id => ({ id, name: "Product " + id, status: "publish", price: "10.00", categories: [], ignored: "PRIVATE" });

function fixture(change = () => {}) {
  const checkpoints = new Map(), verdicts = new Map(), calls = [];
  const step = { async do(name, options, callback) {
    const run = callback ?? options;
    if (!checkpoints.has(name)) checkpoints.set(name, structuredClone(await run()));
    return structuredClone(checkpoints.get(name));
  } };
  const reads = { async products(query) {
    calls.push(structuredClone(query));
    const response = { schema: 1, state: "read", source: "woocommerce_products", site: query.site,
      query, checkedAt: "2026-12-01T07:01:00.000Z", records: [product(query.page)],
      pagination: { page: query.page, total: 2, totalPages: 2, hasMore: query.page < 2 } };
    change(response, calls.length);
    return response;
  } };
  const ledger = {
    async record(id, digest, result) {
      if (!verdicts.has(id)) verdicts.set(id, { digest, result: structuredClone(result) });
      if (verdicts.get(id).digest !== digest) throw new Error("Identity conflict");
      return structuredClone(verdicts.get(id).result);
    },
    async read(id) { return structuredClone(verdicts.get(id)); },
  };
  return { step, reads, ledger, calls, checkpoints, verdicts };
}

test("registered business source uses complete pagination, independent reread and durable replay", async () => {
  const f = fixture(), env = { ...environment(), BLINDMOTION_READS: f.reads };
  const payload = { ...job, intakeDigest: await observationKey(job) };
  const result = await inspectBusinessSource(payload, job.jobId, env, f.step, f.ledger);
  assert.equal(result.state, "verified");
  assert.equal(result.scope, "complete_registered_source_snapshot");
  assert.equal(result.source.count, 2);
  assert.deepEqual(f.calls.map(query => query.page), [1, 2, 1, 2]);
  assert.equal(result.source.records[0].ignored, undefined);
  assert.equal(result.runtime.modelCalls, 0);
  assert.deepEqual(await inspectBusinessSource(payload, job.jobId, env, f.step, f.ledger), result);
  assert.equal(f.calls.length, 4);
});

test("missing source totals cannot establish completeness", async () => {
  const f = fixture(response => { response.pagination.total = null; });
  await assert.rejects(collectBusinessSnapshot(job, f.step, f.reads, "read"), /pagination unconfirmed/);
});

test("duplicate records and changing totals cannot hide a skipped page", async () => {
  const duplicate = fixture(response => { response.records = [product(1)]; });
  await assert.rejects(collectBusinessSnapshot(job, duplicate.step, duplicate.reads, "read"), /Duplicate business source/);
  const changing = fixture(response => { if (response.query.page === 2) response.pagination.total = 1; });
  await assert.rejects(collectBusinessSnapshot(job, changing.step, changing.reads, "read"), /pagination unconfirmed|changed during pagination/);
});

test("partial last pages and exhausted page budgets remain unverified", async () => {
  const partial = fixture(response => { if (response.query.page === 2) response.records = []; });
  await assert.rejects(collectBusinessSnapshot(job, partial.step, partial.reads, "read"), /page is incomplete/);
  const limited = fixture();
  await assert.rejects(collectBusinessSnapshot({ ...job, maxPages: 1 }, limited.step, limited.reads, "read"), /page budget/);
});

test("wrong source identity and mismatched second read cannot create a verdict", async () => {
  const wrong = fixture(response => { response.site = "blindmotion"; });
  await assert.rejects(collectBusinessSnapshot(job, wrong.step, wrong.reads, "read"), /identity mismatch/);
  const drift = fixture((response, count) => { if (count > 2) response.records[0].price = "11.00"; });
  await assert.rejects(inspectBusinessSource({ ...job, intakeDigest: await observationKey(job) }, job.jobId,
    { ...environment(), BLINDMOTION_READS: drift.reads }, drift.step, drift.ledger), /readback changed/);
  assert.equal(drift.verdicts.size, 0);
});

test("blocked source preserves its recognised condition without serializing upstream content", async () => {
  const f = fixture();
  f.reads.products = async () => ({ state: "blocked", condition: "source_http_429", message: "PRIVATE" });
  await assert.rejects(collectBusinessSnapshot(job, f.step, f.reads, "read"), error =>
    error.message === "Business source blocked: source_http_429");
});

test("order snapshots retain payment, refund and line facts while dropping customer fields", async () => {
  const f = fixture();
  const orderJob = { ...job, method: "orders", query: { start_date: "2026-11-30", end_date: "2026-11-30", status: "any", limit: 1 } };
  const reads = { async orders(query) { return { schema: 1, state: "read", source: "woocommerce_orders", site: "blindmotion",
    timeZone: "Australia/Sydney", query, checkedAt: "2026-12-01T07:01:00.000Z",
    records: [{ id: 10257, date_created_utc: "2026-11-30T10:31:47Z", date_paid_gmt: "2026-11-30T10:31:51",
      status: "processing", currency: "AUD", total: "20.00", discount_total: "0.00", shipping_total: "0.00",
      billing: { email: "PRIVATE" }, refunds: [{ total: "-2.00", reason: "PRIVATE" }],
      line_items: [{ product_id: 1609, variation_id: 0, quantity: 1, subtotal: "20.00", total: "20.00", name: "PRIVATE" }] }],
    pagination: { page: 1, total: 1, totalPages: 1, hasMore: false } }; } };
  const result = await collectBusinessSnapshot(orderJob, f.step, reads, "orders");
  assert.equal(result.count, 1);
  assert.equal(result.records[0].date_paid_gmt, "2026-11-30T10:31:51");
  assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
});

test("empty inventories require an explicit verified zero total", async () => {
  const f = fixture(response => { response.records = []; response.pagination = { page: 1, total: 0, totalPages: 0, hasMore: false }; });
  assert.equal((await collectBusinessSnapshot(job, f.step, f.reads, "empty")).count, 0);
});

test("assignment scope, input digest, window and cross-registry job identity are enforced", async () => {
  assert.throws(() => validateBusinessAssignment(job, job.jobId, {}), /Invalid registered business/);
  assert.throws(() => validateBusinessAssignment({ ...job, query: { ...job.query, page: 2 } }, job.jobId, environment()), /Invalid bounded/);
  assert.throws(() => validateBusinessAssignment({ ...job, method: "delete" }, job.jobId, environment()), /Invalid registered business/);
  const f = fixture();
  await assert.rejects(inspectBusinessSource({ ...job, intakeDigest: "wrong" }, job.jobId,
    { ...environment(), BLINDMOTION_READS: f.reads }, f.step, f.ledger), /intake identity/);
  assert.equal(f.calls.length, 0);
  assert.equal(intakeRegistrations(environment()).length, 1);
  assert.throws(() => intakeRegistrations({ ...environment(), SCHEDULED_BUSINESS_ASSIGNMENTS: JSON.stringify([
    registration, { ...registration, closesAt: registration.opensAt }]) }), /window/);
  assert.throws(() => intakeRegistrations({ ...environment(), SCHEDULED_BUSINESS_ASSIGNMENTS: JSON.stringify([registration, registration]) }), /Duplicate/);
});

test("business scheduling reserves once and reconciles an uncertain create without redispatch", async () => {
  const env = { ...environment(), BLINDMOTION_READS: { products() {} } };
  const records = new Map();
  const ledger = {
    async registerIntake(value, digest) {
      if (!records.has(value.job.jobId)) records.set(value.job.jobId, { jobId: job.jobId, digest, state: "registered", dispatchReserved: false });
      return records.get(job.jobId);
    },
    async reserveIntake(id) { const prior = records.get(id); if (prior.dispatchReserved) return false; prior.dispatchReserved = true; return true; },
    async readIntake(id) { return records.get(id); },
    async recordIntake(id, digest, update) { Object.assign(records.get(id), update); return records.get(id); },
  };
  let creates = 0;
  env.PR_INSPECTION = {
    async createBatch() { creates++; throw new Error("Acknowledgement lost"); },
    async get() { return { async status() { return { status: "running" }; } }; },
  };
  const now = Date.parse("2026-12-01T07:15:00Z");
  assert.equal((await dispatchRegisteredAssignments(now, env, ledger, now))[0].state, "dispatch_unconfirmed");
  assert.equal((await dispatchRegisteredAssignments(now, env, ledger, now))[0].state, "running");
  assert.equal(creates, 1);
});
