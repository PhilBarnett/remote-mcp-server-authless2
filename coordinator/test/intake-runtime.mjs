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
const directory = await mkdtemp(join(tmpdir(), "blindmotion-intake-"));
const tick = Math.floor(Date.now() / 60000) * 60000;
const job = { jobId: "intake-native-1", repo: "Example/project", pr: 27 };
const registered = { job, opensAt: new Date(tick).toISOString(), closesAt: new Date(tick + 600000).toISOString() };
const missed = { job: { ...job, jobId: "intake-native-missed" },
  opensAt: new Date(tick - 600000).toISOString(), closesAt: new Date(tick - 300000).toISOString() };
let workerCalls = 0, githubReads = 0;

function runtime() {
  return new Miniflare({ name: config.name, modules: true, modulesRoot: root,
    scriptPath: join(root, config.main), compatibilityDate: config.compatibility_date,
    cf: false, host: "127.0.0.1", durableObjectsPersist: join(directory, "objects"),
    workflowsPersist: join(directory, "workflows"),
    workflows: { [workflow.binding]: { name: workflow.name, className: workflow.class_name } },
    durableObjects: { VERDICTS: { className: "VerdictLedger", useSQLite: true } },
    bindings: { ALLOWED_GITHUB_REPOSITORIES: job.repo, SCHEDULED_PR_ASSIGNMENTS: JSON.stringify([registered, missed]) },
    serviceBindings: { PR_WORKER: async request => {
      assert.equal(request.url, "https://internal/inspect-pull-request");
      const assignment = await request.json();
      workerCalls++;
      return Response.json({ ...assignment, url: `https://github.com/${job.repo}/pull/${job.pr}`, merged: false, mergeCommit: null });
    } },
    outboundService: async request => {
      assert.equal(request.url, `https://api.github.com/repos/${job.repo}/pulls/${job.pr}`);
      assert.equal(request.method, "GET");
      githubReads++;
      return Response.json({ number: job.pr, html_url: request.url.replace("api.github.com/repos", "github.com").replace("/pulls/", "/pull/"),
        merged: false, merge_commit_sha: "a".repeat(40), merged_at: null });
    },
  });
}

let instance = runtime();
try {
  const service = await instance.getWorker();
  const env = await instance.getBindings();
  const ledger = env.VERDICTS.get(env.VERDICTS.idFromName("scheduled-assignment-intake-staging"));
  await Promise.all([
    service.scheduled({ scheduledTime: new Date(tick + 1000), cron: "*/15 * * * *" }),
    service.scheduled({ scheduledTime: new Date(tick + 2000), cron: "*/15 * * * *" }),
  ]);
  const deadline = Date.now() + 20000;
  let state;
  do {
    await ledger.intake(tick);
    state = await ledger.readIntake(job.jobId);
    if (state.state === "verified") break;
    await delay(100);
  } while (Date.now() < deadline);
  assert.equal(state.state, "verified", JSON.stringify(state));
  assert.equal((await ledger.readIntake(missed.job.jobId)).state, "missed_dispatch");
  assert.equal(workerCalls, 1);
  assert.equal(githubReads, 1);
  assert.equal((await service.fetch("https://worker.invalid/")).status, 404);
  state = JSON.parse(JSON.stringify(state));
  await instance.dispose();

  instance = runtime();
  const reopened = await instance.getBindings();
  const recovered = reopened.VERDICTS.get(reopened.VERDICTS.idFromName("scheduled-assignment-intake-staging"));
  await recovered.intake(tick);
  assert.deepEqual(JSON.parse(JSON.stringify(await recovered.readIntake(job.jobId))), state);
  assert.equal(workerCalls, 1);
  assert.equal(githubReads, 1);
  console.log(JSON.stringify({ environment: "local workerd Cron, Workflow and persistent SQLite; simulated worker and GitHub",
    workerCalls, githubReads, afterRestart: await recovered.readIntake(job.jobId),
    expiredRegistration: await recovered.readIntake(missed.job.jobId) }, null, 2));
} finally {
  await instance.dispose();
  await rm(directory, { recursive: true, force: true });
}
