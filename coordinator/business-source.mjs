import { validateCurtainReadiness } from "./curtain-readiness.mjs";
import { observationKey } from "./coordinator.mjs";
import { validateStagingTextJob } from "./staging-text.mjs";

const retry = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" };
const productFields = ["id", "name", "slug", "sku", "status", "type", "price", "regular_price", "sale_price", "on_sale", "stock_status"];
const orderFields = ["id", "date_created_utc", "date_paid_gmt", "status", "currency", "total", "discount_total", "shipping_total"];
const fields = (record, names) => Object.fromEntries(names.filter(name => record[name] !== undefined).map(name => [name, record[name]]));

function exactKeys(value, names) {
  return value && !Array.isArray(value) && Object.keys(value).sort().join(",") === [...names].sort().join(",");
}

function calendarDate(value) {
  return typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function validateBusinessAssignment(job, instanceId, env) {
  if (job?.kind === "curtain-readiness") return validateCurtainReadiness(job, instanceId, env);
  if (job?.kind === "staging-text") return validateStagingTextJob(job, instanceId, env);
  const allowedTasks = (env.ALLOWED_BUSINESS_TASK_IDS || "").split(",").map(value => value.trim()).filter(Boolean);
  if (!exactKeys(job, ["jobId", "kind", "taskId", "method", "query", "maxPages"]) ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(job.jobId) || job.jobId !== instanceId ||
      job.kind !== "business-source" || !allowedTasks.includes(job.taskId) ||
      !["products", "orders"].includes(job.method) || !Number.isSafeInteger(job.maxPages) ||
      job.maxPages < 1 || job.maxPages > 20) throw new Error("Invalid registered business assignment");
  const query = job.query;
  const supported = job.method === "products"
    ? ["site", "status", "limit", "search", "category_id"] : ["start_date", "end_date", "status", "limit"];
  if (!query || Array.isArray(query) || Object.keys(query).some(key => !supported.includes(key)) ||
      !Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 100) {
    throw new Error("Invalid bounded business query");
  }
  if (job.method === "products") {
    if (!["blindmotion", "equinox"].includes(query.site) ||
        !["publish", "draft", "pending", "private", "any"].includes(query.status) ||
        (query.search !== undefined && (typeof query.search !== "string" || query.search.length > 200)) ||
        (query.category_id !== undefined && (!Number.isSafeInteger(query.category_id) || query.category_id < 1))) {
      throw new Error("Invalid registered product query");
    }
  } else if (!calendarDate(query.start_date) || !calendarDate(query.end_date) || query.start_date > query.end_date ||
      !["pending", "processing", "on-hold", "completed", "cancelled", "refunded", "failed", "any"].includes(query.status)) {
    throw new Error("Invalid registered order query");
  }
  return job;
}

export function businessRegistrations(env) {
  const registrations = JSON.parse(env.SCHEDULED_BUSINESS_ASSIGNMENTS || "[]");
  if (!Array.isArray(registrations)) throw new Error("Business registrations must be an array");
  for (const registration of registrations) {
    if (!exactKeys(registration, ["job", "opensAt", "closesAt"])) throw new Error("Invalid business registration");
    validateBusinessAssignment(registration.job, registration.job?.jobId, env);
  }
  return registrations;
}

function projectRecord(record, method) {
  if (!record || !Number.isSafeInteger(record.id) || record.id < 1) throw new Error("Invalid source record identity");
  if (method === "products") {
    if (!Array.isArray(record.categories)) throw new Error("Missing source product categories");
    return { ...fields(record, productFields), categories: record.categories.map(category => fields(category, ["id", "name", "slug"])) };
  }
  if (!Array.isArray(record.refunds) || !Array.isArray(record.line_items)) throw new Error("Incomplete source order projection");
  return { ...fields(record, orderFields), refunds: record.refunds.map(refund => fields(refund, ["total"])),
    line_items: record.line_items.map(line => fields(line, ["product_id", "variation_id", "quantity", "subtotal", "total"])) };
}

export async function collectBusinessSnapshot(job, step, reads, checkpoint) {
  const records = [], pages = [], ids = new Set();
  let total = null, totalPages = null;
  for (let page = 1; page <= job.maxPages; page++) {
    const query = { ...job.query, page };
    const response = await step.do(checkpoint + "-page-" + page, retry, async () => {
      const result = await reads[job.method](query);
      if (result?.state !== "read") throw new Error("Business source blocked: " +
        (/^source_(?:http_\d{3}|unavailable)$/.test(result?.condition) ? result.condition : "source_unconfirmed"));
      const expectedSite = job.method === "products" ? query.site : "blindmotion";
      const expectedSource = job.method === "products" ? "woocommerce_products" : "woocommerce_orders";
      if (result.schema !== 1 || result.site !== expectedSite || result.source !== expectedSource ||
          (job.method === "orders" && result.timeZone !== "Australia/Sydney") ||
          !Number.isFinite(Date.parse(result.checkedAt)) || !Array.isArray(result.records) ||
          await observationKey(result.query) !== await observationKey(query)) throw new Error("Business source identity mismatch");
      return { checkedAt: result.checkedAt, pagination: result.pagination,
        records: result.records.map(record => projectRecord(record, job.method)) };
    });
    const pagination = response.pagination;
    if (!pagination || pagination.page !== page || !Number.isSafeInteger(pagination.total) || pagination.total < 0 ||
        !Number.isSafeInteger(pagination.totalPages) || pagination.totalPages < 0 ||
        pagination.totalPages !== Math.ceil(pagination.total / job.query.limit) ||
        pagination.hasMore !== (page < pagination.totalPages)) throw new Error("Business source pagination unconfirmed");
    if (total === null) { total = pagination.total; totalPages = pagination.totalPages; }
    if (pagination.total !== total || pagination.totalPages !== totalPages) throw new Error("Business source changed during pagination");
    const expectedCount = Math.min(job.query.limit, Math.max(0, total - (page - 1) * job.query.limit));
    if (response.records.length !== expectedCount) throw new Error("Business source page is incomplete");
    for (const record of response.records) {
      if (ids.has(record.id)) throw new Error("Duplicate business source record across pages");
      ids.add(record.id);
      records.push(record);
    }
    pages.push({ page, checkedAt: response.checkedAt, count: response.records.length });
    if (new TextEncoder().encode(JSON.stringify(records)).length > 400000) throw new Error("Business source evidence exceeds bounded storage");
    if (!pagination.hasMore) {
      records.sort((left, right) => left.id - right.id);
      const digest = await observationKey({ method: job.method, query: job.query, records });
      return { digest, count: records.length, pages, records };
    }
  }
  throw new Error("Business source exceeds registered page budget");
}

export async function inspectBusinessSource(payload, instanceId, env, step, ledger) {
  const { intakeDigest, ...job } = payload;
  validateBusinessAssignment(job, instanceId, env);
  const digest = await observationKey(job);
  if (intakeDigest !== digest) throw new Error("Business worker intake identity mismatch");
  const registration = businessRegistrations(env).find(entry => entry.job.jobId === job.jobId);
  if (!registration || await observationKey(registration.job) !== digest) throw new Error("Business assignment is not registered");
  if (typeof env.BLINDMOTION_READS?.[job.method] !== "function") throw new Error("Business source binding is unavailable");
  const pinned = await step.do("business-pin-input", () => digest);
  if (pinned !== digest) throw new Error("Business assignment identity changed");
  const source = await collectBusinessSnapshot(job, step, env.BLINDMOTION_READS, "business-source");
  const readback = await collectBusinessSnapshot(job, step, env.BLINDMOTION_READS, "business-readback");
  if (source.digest !== readback.digest || source.count !== readback.count) throw new Error("Independent business source readback changed");
  const result = { jobId: job.jobId, intakeDigest: digest, state: "verified", taskId: job.taskId,
    scope: "complete_registered_source_snapshot", owner: "ChatGPT Work", source: { method: job.method, query: job.query,
      digest: source.digest, count: source.count, pages: source.pages, readbackPages: readback.pages, records: source.records },
    runtime: { type: "cloudflare_workflows", modelCalls: 0 },
    next: "Evaluate this verified source snapshot against the original business task acceptance criteria" };
  const recorded = await step.do("business-record-result", retry, () => ledger.record(job.jobId, digest, result));
  return step.do("business-readback-result", retry, async () => {
    const saved = await ledger.read(job.jobId);
    if (saved?.digest !== digest || JSON.stringify(saved.result) !== JSON.stringify(recorded)) throw new Error("Business result failed durable readback");
    return saved.result;
  });
}
