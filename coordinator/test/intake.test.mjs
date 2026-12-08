import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { observationKey } from "../coordinator.mjs";
import { initIntake, readIntake, registerIntake, reserveIntake, recordIntake,
  intakeRegistrations, dispatchRegisteredAssignments, syncIntakeAlerts } from "../intake.mjs";
import { initAlerts, readAlert, claimAlert, alertTask, alertAssignee } from "../notifications.mjs";

const opens = Date.parse("2026-11-30T10:00:00Z");
const job = { jobId: "registered-pr-1", repo: "Example/project", pr: 27 };
const registration = { job, opensAt: new Date(opens).toISOString(), closesAt: new Date(opens + 300000).toISOString() };

function setup() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec(query, ...args) {
    const statement = db.prepare(query);
    return statement.columns().length ? statement.all(...args) : (statement.run(...args), []);
  } };
  initIntake(sql);
  initAlerts(sql);
  const ledger = {
    readIntake: (...args) => readIntake(sql, ...args),
    registerIntake: (...args) => registerIntake(sql, ...args),
    reserveIntake: (...args) => reserveIntake(sql, ...args),
    recordIntake: (...args) => recordIntake(sql, ...args),
    readAlert: (...args) => readAlert(sql, ...args),
    claimAlert: (...args) => claimAlert(sql, ...args),
  };
  const creates = [];
  const env = { SCHEDULED_PR_ASSIGNMENTS: JSON.stringify([registration]), ALLOWED_GITHUB_REPOSITORIES: job.repo,
    PR_WORKER: {}, PR_INSPECTION: {
      async createBatch(batch) { creates.push(batch); },
      async get(id) { assert.equal(id, job.jobId); return { status: async () => ({ status: "running" }) }; },
    } };
  return { db, ledger, env, creates };
}

test("registered intake remains inert before its window and records a missed start after expiry", async () => {
  const h = setup();
  try {
    assert.equal((await dispatchRegisteredAssignments(opens - 1000, h.env, h.ledger, opens - 500))[0].state, "registered");
    assert.equal((await dispatchRegisteredAssignments(opens, h.env, h.ledger, opens + 300000))[0].state, "missed_dispatch");
    assert.equal((await dispatchRegisteredAssignments(opens + 400000, h.env, h.ledger, opens + 400000))[0].state, "missed_dispatch");
    assert.equal(h.creates.length, 0);
  } finally { h.db.close(); }
});

test("accepted dispatch with a lost acknowledgement is reconciled without another create", async () => {
  const h = setup();
  try {
    h.env.PR_INSPECTION.createBatch = async batch => { h.creates.push(batch); throw new Error("lost reply"); };
    assert.equal((await dispatchRegisteredAssignments(opens, h.env, h.ledger, opens + 1000))[0].state, "dispatch_unconfirmed");
    assert.equal((await dispatchRegisteredAssignments(opens + 60000, h.env, h.ledger, opens + 61000))[0].state, "running");
    assert.equal(h.creates.length, 1);
    assert.equal(h.creates[0][0].params.intakeDigest, await observationKey(job));
    assert.equal(h.ledger.readIntake(job.jobId).automaticRedispatch, false);
  } finally { h.db.close(); }
});

test("an invisible uncertain dispatch retains its reservation beyond the start window", async () => {
  const h = setup();
  try {
    h.env.PR_INSPECTION.createBatch = async batch => { h.creates.push(batch); throw new Error("lost reply"); };
    h.env.PR_INSPECTION.get = async () => { throw new Error("instance cannot be read"); };
    await dispatchRegisteredAssignments(opens, h.env, h.ledger, opens + 1000);
    const [result] = await dispatchRegisteredAssignments(opens + 600000, h.env, h.ledger, opens + 600001);
    assert.equal(result.state, "dispatch_unconfirmed");
    assert.equal(result.dispatchReserved, true);
    assert.equal(h.creates.length, 1);
  } finally { h.db.close(); }
});

test("completion requires the actual registered input and a verified worker result", async () => {
  for (const output of [undefined, { jobId: job.jobId, state: "verified" },
    { jobId: "other", state: "verified", intakeDigest: await observationKey(job) },
    { jobId: job.jobId, state: "blocked", intakeDigest: await observationKey(job) },
    { jobId: job.jobId, state: "verified", intakeDigest: await observationKey(job) }]) {
    const h = setup();
    try {
      h.env.PR_INSPECTION.get = async () => ({ status: async () => ({ status: "complete", output }) });
      const [result] = await dispatchRegisteredAssignments(opens, h.env, h.ledger, opens + 1000);
      assert.equal(result.state, output?.jobId === job.jobId && output?.intakeDigest && output.state === "verified"
        ? "verified" : "worker_result_unverified");
      await dispatchRegisteredAssignments(opens + 60000, h.env, h.ledger, opens + 61000);
      assert.equal(h.creates.length, 1);
    } finally { h.db.close(); }
  }
});

test("the same ID cannot acquire another payload or start window", async () => {
  const h = setup();
  try {
    await dispatchRegisteredAssignments(opens, h.env, h.ledger, opens + 1000);
    for (const changed of [{ ...registration, job: { ...job, pr: 28 } },
      { ...registration, closesAt: new Date(opens + 600000).toISOString() }]) {
      h.env.SCHEDULED_PR_ASSIGNMENTS = JSON.stringify([changed]);
      await assert.rejects(() => dispatchRegisteredAssignments(opens, h.env, h.ledger, opens + 1000), /identity conflict/);
    }
    assert.equal(h.creates.length, 1);
  } finally { h.db.close(); }
});

test("all registrations are validated before the first dispatch", async () => {
  const h = setup();
  try {
    for (const entries of [[registration, registration], [registration, { ...registration, job: { ...job, repo: "Other/repo" } }],
      [{ ...registration, opensAt: "2026-02-30T10:00:00Z" }], [{ ...registration, job: { ...job, token: "forbidden" } }]]) {
      h.env.SCHEDULED_PR_ASSIGNMENTS = JSON.stringify(entries);
      await assert.rejects(() => dispatchRegisteredAssignments(opens, h.env, h.ledger, opens + 1000));
    }
    assert.equal(h.creates.length, 0);
    assert.deepEqual(intakeRegistrations({}), []);
  } finally { h.db.close(); }
});

test("a missing worker can be configured during the original authorized window", async () => {
  const h = setup();
  try {
    delete h.env.PR_WORKER;
    assert.equal((await dispatchRegisteredAssignments(opens, h.env, h.ledger, opens + 1000))[0].state, "worker_unavailable");
    assert.equal(h.creates.length, 0);
    h.env.PR_WORKER = {};
    assert.equal((await dispatchRegisteredAssignments(opens + 60000, h.env, h.ledger, opens + 61000))[0].state, "running");
    assert.equal(h.creates.length, 1);
  } finally { h.db.close(); }
});

test("a future or stale scheduled tick cannot create a new instance", async () => {
  const h = setup();
  try {
    await dispatchRegisteredAssignments(opens + 60000, h.env, h.ledger, opens + 1000);
    await dispatchRegisteredAssignments(opens - 60000, h.env, h.ledger, opens + 1000);
    assert.equal(h.creates.length, 0);
  } finally { h.db.close(); }
});

test("intake alert acknowledgements and resolution reconcile one original assigned comment", async () => {
  const h = setup();
  const comments = [];
  let posts = 0, puts = 0;
  const fetcher = async (url, options) => {
    if (options.method === "POST") {
      assert.equal(url, `https://api.clickup.com/api/v2/task/${alertTask}/comment`);
      const body = JSON.parse(options.body);
      assert.equal(body.assignee, alertAssignee);
      assert.equal(body.notify_all, true);
      comments.push({ id: "9901", date: String(opens + 1000), comment_text: body.comment_text,
        assignee: { id: body.assignee }, resolved: false });
      posts++;
      return new Response(null, { status: 503 });
    }
    if (options.method === "PUT") {
      assert.equal(url, "https://api.clickup.com/api/v2/comment/9901");
      comments[0].resolved = JSON.parse(options.body).resolved;
      puts++;
      return new Response(null, { status: 503 });
    }
    assert.equal(url, `https://api.clickup.com/api/v2/task/${alertTask}/comment`);
    return Response.json({ comments });
  };
  try {
    delete h.env.PR_WORKER;
    Object.assign(h.env, { ALERT_CLICKUP_TASK_ID: alertTask, CLICKUP_ALERT_TOKEN: "fixture-token" });
    let outcomes = await dispatchRegisteredAssignments(opens, h.env, h.ledger, opens + 1000);
    outcomes = await syncIntakeAlerts(outcomes, h.env, h.ledger, fetcher);
    assert.equal(outcomes[0].notification.state, "delivery_unconfirmed");
    outcomes = await syncIntakeAlerts(outcomes, h.env, h.ledger, fetcher);
    assert.equal(outcomes[0].notification.state, "verified_in_clickup");
    assert.equal(outcomes[0].notification.commentId, "9901");
    assert.equal(posts, 1);
    h.env.PR_WORKER = {};
    h.env.PR_INSPECTION.get = async () => ({ status: async () => ({ status: "complete",
      output: { jobId: job.jobId, state: "verified", intakeDigest: await observationKey(job) } }) });
    outcomes = await dispatchRegisteredAssignments(opens + 60000, h.env, h.ledger, opens + 61000);
    outcomes = await syncIntakeAlerts(outcomes, h.env, h.ledger, fetcher);
    assert.equal(outcomes[0].state, "verified");
    assert.equal(outcomes[0].notification.state, "delivery_unconfirmed");
    outcomes = await syncIntakeAlerts(outcomes, h.env, h.ledger, fetcher);
    assert.equal(outcomes[0].notification.state, "resolved_in_clickup");
    assert.equal(outcomes[0].notification.commentId, "9901");
    assert.equal(comments[0].resolved, true);
    assert.equal(posts, 1);
    assert.equal(puts, 1);
    assert.equal(h.creates.length, 1);
  } finally { h.db.close(); }
});

test("failed intake alert access stays owned without claiming delivery", async () => {
  const h = setup();
  try {
    delete h.env.PR_WORKER;
    const outcomes = await dispatchRegisteredAssignments(opens, h.env, h.ledger, opens + 1000);
    const [stored] = await syncIntakeAlerts(outcomes, h.env, h.ledger, () => assert.fail("No alert credential configured"));
    assert.equal(stored.state, "worker_unavailable");
    assert.equal(stored.notification.state, "delivery_unconfirmed");
    assert.equal(stored.notification.owner, "ChatGPT Work");
    assert.equal(h.creates.length, 0);
  } finally { h.db.close(); }
});

test("time spent reconciling one assignment cannot admit another after its deadline", async () => {
  const h = setup();
  let now = opens + 1000;
  try {
    h.env.SCHEDULED_PR_ASSIGNMENTS = JSON.stringify([registration,
      { ...registration, job: { ...job, jobId: "registered-pr-2" } }]);
    h.env.PR_INSPECTION.get = async id => {
      assert.equal(id, job.jobId);
      return { status: async () => { now = opens + 300000; return { status: "running" }; } };
    };
    const result = await dispatchRegisteredAssignments(opens, h.env, h.ledger, () => now);
    assert.deepEqual(result.map(item => item.state), ["running", "missed_dispatch"]);
    assert.equal(h.creates.length, 1);
  } finally { h.db.close(); }
});

test("a start window expiring during reservation cannot dispatch", async () => {
  const h = setup();
  let now = opens + 1000;
  const reserve = h.ledger.reserveIntake;
  try {
    h.ledger.reserveIntake = (...args) => {
      const reserved = reserve(...args);
      now = opens + 300000;
      return reserved;
    };
    const [result] = await dispatchRegisteredAssignments(opens, h.env, h.ledger, () => now);
    assert.equal(result.state, "missed_dispatch");
    assert.equal(h.creates.length, 0);
  } finally { h.db.close(); }
});

test("the registered AI route admits only its bound exact assignment", async () => {
  const h = setup();
  try {
    delete h.env.PR_WORKER;
    h.env.CF_AI_REGISTERED_PR_ASSIGNMENTS = JSON.stringify([job]);
    assert.equal((await dispatchRegisteredAssignments(opens, h.env, h.ledger, opens + 1000))[0].state, "worker_unavailable");
    h.env.AI = { run: async () => assert.fail("Inference belongs to the Workflow") };
    assert.equal((await dispatchRegisteredAssignments(opens, h.env, h.ledger, opens + 2000))[0].state, "running");
    assert.equal(h.creates.length, 1);
  } finally { h.db.close(); }
});
