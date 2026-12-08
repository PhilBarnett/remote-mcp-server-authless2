import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Miniflare } from "miniflare";

const root = fileURLToPath(new URL("../", import.meta.url));
const config = JSON.parse(await readFile(join(root, "wrangler.jsonc"), "utf8"));
const workflow = config.workflows.find(value => value.binding === "PR_INSPECTION");
const directory = await mkdtemp(join(tmpdir(), "blindmotion-business-"));
const tick = Math.floor(Date.now() / 60000) * 60000;
const jobs = [
  { jobId: "business-native-products", kind: "business-source", taskId: "fixture-task-products", method: "products",
    query: { site: "equinox", status: "publish", limit: 1 }, maxPages: 3 },
  { jobId: "business-native-orders", kind: "business-source", taskId: "fixture-task-orders", method: "orders",
    query: { start_date: "2026-11-30", end_date: "2026-11-30", status: "any", limit: 1 }, maxPages: 3 },
];
const registrations = jobs.map(job => ({ job, opensAt: new Date(tick - 60000).toISOString(), closesAt: new Date(tick + 600000).toISOString() }));
const calls = { products: 0, orders: 0 };

function runtime() {
  return new Miniflare({ cf: false, host: "127.0.0.1", durableObjectsPersist: join(directory, "objects"),
    workflowsPersist: join(directory, "workflows"), workers: [{
      name: config.name, modules: true, modulesRoot: root, scriptPath: join(root, config.main),
      compatibilityDate: config.compatibility_date,
      workflows: { [workflow.binding]: { name: workflow.name, className: workflow.class_name } },
      durableObjects: { VERDICTS: { className: "VerdictLedger", useSQLite: true } },
      bindings: { SCHEDULED_PR_ASSIGNMENTS: "[]", SCHEDULED_BUSINESS_ASSIGNMENTS: JSON.stringify(registrations),
        ALLOWED_BUSINESS_TASK_IDS: jobs.map(job => job.taskId).join(",") },
      serviceBindings: { BLINDMOTION_READS: { name: "business-source-fixture", entrypoint: "FixtureReads" } },
      outboundService: () => { throw new Error("Unexpected external request"); },
    }, {
      name: "business-source-fixture", modules: true, compatibilityDate: config.compatibility_date,
      script: `import {WorkerEntrypoint} from 'cloudflare:workers';
        export class FixtureReads extends WorkerEntrypoint {
          async products(query) { return (await fetch('https://fixture.invalid/products', {method:'POST',body:JSON.stringify(query)})).json(); }
          async orders(query) { return (await fetch('https://fixture.invalid/orders', {method:'POST',body:JSON.stringify(query)})).json(); }
        }`,
      outboundService: async request => {
        const method = new URL(request.url).pathname.slice(1), query = await request.json();
        calls[method]++;
        if (method === "products" && calls.products === 1) return Response.json({ state: "blocked", condition: "source_http_503" });
        const records = method === "products"
          ? [{ id: query.page, name: "Product " + query.page, price: "10.00", status: "publish", categories: [] }]
          : [{ id: 10257, date_created_utc: "2026-11-30T10:31:47Z", date_paid_gmt: "2026-11-30T10:31:51",
            status: "processing", currency: "AUD", total: "20.00", discount_total: "0.00", shipping_total: "0.00",
            refunds: [], line_items: [{ product_id: 1609, variation_id: 0, quantity: 1, subtotal: "20.00", total: "20.00" }] }];
        const total = method === "products" ? 2 : 1;
        return Response.json({ schema: 1, state: "read", source: "woocommerce_" + method,
          site: method === "products" ? query.site : "blindmotion", timeZone: "Australia/Sydney",
          checkedAt: new Date().toISOString(), query, records,
          pagination: { page: query.page, total, totalPages: total, hasMore: query.page < total } });
      },
    }] });
}

let instance = runtime();
try {
  let env = await instance.getBindings(config.name);
  let ledger = env.VERDICTS.get(env.VERDICTS.idFromName("scheduled-assignment-intake-staging"));
  const service = await instance.getWorker(config.name);
  await Promise.all([service.scheduled({ scheduledTime: new Date(tick), cron: "*/15 * * * *" }),
    service.scheduled({ scheduledTime: new Date(tick), cron: "*/15 * * * *" })]);
  const deadline = Date.now() + 25000;
  let states;
  do {
    await ledger.intake(tick);
    states = await Promise.all(jobs.map(job => ledger.readIntake(job.jobId)));
    if (states.every(state => state.state === "verified")) break;
    await delay(100);
  } while (Date.now() < deadline);
  assert.equal(states.every(state => state.state === "verified"), true, JSON.stringify(states));
  assert.deepEqual(calls, { products: 5, orders: 2 });
  for (const job of jobs) {
    const output = (await (await env.PR_INSPECTION.get(job.jobId)).status()).output;
    assert.equal(output.state, "verified");
    assert.equal(output.scope, "complete_registered_source_snapshot");
    assert.equal(output.source.count, job.method === "products" ? 2 : 1);
    assert.equal(output.runtime.modelCalls, 0);
  }
  const saved = JSON.parse(JSON.stringify(states));
  await instance.dispose();
  instance = runtime();
  env = await instance.getBindings(config.name);
  ledger = env.VERDICTS.get(env.VERDICTS.idFromName("scheduled-assignment-intake-staging"));
  await ledger.intake(tick);
  const reopened = await Promise.all(jobs.map(job => ledger.readIntake(job.jobId)));
  assert.deepEqual(JSON.parse(JSON.stringify(reopened)), saved);
  assert.deepEqual(calls, { products: 5, orders: 2 });
  console.log(JSON.stringify({ environment: "local workerd Cron, Workflow, RPC binding and persistent SQLite with simulated business sources",
    calls, verifiedJobs: reopened.map(state => state.jobId), restartRetainedResults: true, modelCalls: 0 }, null, 2));
} finally {
  await instance.dispose();
  await rm(directory, { recursive: true, force: true });
}
