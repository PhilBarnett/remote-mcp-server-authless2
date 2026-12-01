import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Miniflare } from "miniflare";

const root = fileURLToPath(new URL("../", import.meta.url));
const config = JSON.parse(await readFile(join(root, "wrangler.jsonc"), "utf8"));

export async function runPullRequest(job, worker, github, scheduled = false) {
  const w = config.workflows.find(w => w.binding === "PR_INSPECTION");
  const tick = Math.floor(Date.now() / 60_000) * 60_000;
  const asUtcMinute = time => new Date(time).toISOString().replace(".000Z", "Z");
  const registration = { ...job, opensAt: asUtcMinute(tick), closesAt: asUtcMinute(tick + 5 * 60_000) };
  const instance = new Miniflare({
    name: config.name, modules: true, modulesRoot: root, scriptPath: join(root, config.main),
    compatibilityDate: config.compatibility_date, host: "127.0.0.1", cf: false,
    workflows: { [w.binding]: { name: w.name, className: w.class_name } },
    bindings: { ALLOWED_GITHUB_REPOSITORIES: job.repo, ONE_OFF_PR_ASSIGNMENT: JSON.stringify(registration) },
    serviceBindings: { PR_WORKER: async request => {
      assert.equal(request.url, "https://internal/inspect-pull-request");
      assert.equal(request.method, "POST");
      return Response.json(await worker(await request.json()));
    } },
    outboundService: async request => {
      assert.equal(request.url, "https://api.github.com/repos/" + job.repo + "/pulls/" + job.pr);
      assert.equal(request.method, "GET");
      return Response.json(await github());
    },
  });
  try {
    const env = await instance.getBindings();
    if (scheduled) {
      const service = await instance.getWorker(config.name);
      for (let delivery = 0; delivery < 2; delivery++) {
        const result = await service.scheduled({ scheduledTime: new Date(tick), cron: "* * * * *" });
        assert.equal(result.outcome, "ok");
      }
    } else {
      await env[w.binding].create({ id: job.jobId, params: job });
    }
    const run = await env[w.binding].get(job.jobId);
    const deadline = Date.now() + 190000;
    while (Date.now() < deadline) {
      const s = await run.status();
      if (s.status === "complete") return s.output;
      if (s.status === "errored" || s.status === "terminated") throw new Error(JSON.stringify(s));
      await delay(250);
    }
    throw new Error("Timed out waiting for PR worker");
  } finally { await instance.dispose(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const job = {jobId:"fixture-pr-1",repo:"Example/only-this-repo",pr:27};
  const src = {html_url:"https://github.com/Example/only-this-repo/pull/27", number:27, merged:false,
    merged_at:null, merge_commit_sha:"a".repeat(40)};
  const calls = [];
  const r = await runPullRequest(job, async a => {
    calls.push(a.attempt);
    return { ...a, url: a.attempt === 1 ? src.html_url + "9" : src.html_url, merged:false, mergeCommit:null };
  }, async () => src, true);
  assert.deepEqual(calls, [1, 2]);
  assert.deepEqual(r.attempts, [{attempt:1,check:"wrong_assignment"},{attempt:2,check:"verified"}]);
  console.log(JSON.stringify(r));
}
