import { githubRateLimitWait, githubReadbackError } from "./cloudflare-ai.mjs";
import { observationKey } from "./coordinator.mjs";
import { project } from "./projection.mjs";
import { commentPages } from "./receipt.mjs";

const repo = "PhilBarnett/BmIdempiere";
const taskId = "14ym01uvycn";
const prUrl = "https://github.com/" + repo + "/pull/29";
const retry = { retries: { limit: 2, delay: "2 seconds", backoff: "exponential" }, timeout: "1 minute" };

export function validateCurtainReadiness(job, instanceId, env) {
  if (Object.keys(job).sort().join(",") !== "jobId,kind,taskId" ||
      job.kind !== "curtain-readiness" || job.taskId !== taskId ||
      job.jobId !== instanceId || !/^bm-stage6-curtain-readiness-[a-z0-9-]{1,40}$/.test(instanceId) ||
      !(env.ALLOWED_BUSINESS_TASK_IDS || "").split(",").map(id => id.trim()).includes(taskId)) {
    throw new Error("Invalid registered curtain readiness assignment");
  }
  return job;
}

export async function runCurtainReadiness(payload, instanceId, env, step, ledger, fetcher = fetch) {
  const { intakeDigest, ...job } = payload;
  validateCurtainReadiness(job, instanceId, env);
  if (await observationKey(job) !== intakeDigest) throw new Error("Curtain readiness intake identity mismatch");
  if (!env.CLICKUP_READ_TOKEN || !env.CLICKUP_PROJECTION_TOKEN) {
    throw new Error("Curtain readiness source or projection authorization missing");
  }
  if (!env.BLINDMOTION_READS?.curtainPullRequest) throw new Error("Authenticated curtain GitHub source unavailable");
  let pr;
  for (let cycle = 0; cycle < 2; cycle++) {
    pr = await step.do(cycle ? "read-curtain-pull-request-after-reset" : "read-curtain-pull-request", retry, async () => {
    const source = await env.BLINDMOTION_READS.curtainPullRequest();
    if (source?.authentication !== "github_app_installation" || source.repositoryId !== 237606487 ||
        !Number.isInteger(source.status) || source.status < 200 || source.status > 599) {
      throw new Error("Authenticated curtain GitHub source identity unconfirmed");
    }
    const response = new Response(null, { status: source.status, headers: source.headers });
    if (!response.ok) {
      const wait = githubRateLimitWait(response);
      if (wait) return wait;
      throw githubReadbackError(response);
    }
    const record = source.record;
    if (record?.html_url !== prUrl || record.number !== 29 || typeof record?.draft !== "boolean" || typeof record.merged !== "boolean" ||
        !/^[a-f0-9]{40}$/.test(record.head?.sha) || !["open", "closed"].includes(record.state)) {
      throw new Error("Curtain readiness PR identity or state unconfirmed");
    }
    return { url: prUrl, head: record.head.sha, draft: record.draft, state: record.state, merged: record.merged,
      authentication: source.authentication };
  });
    if (pr?.sourceWait !== "github_rate_limit") break;
    if (cycle === 1) throw new Error("GitHub rate limit persisted after bounded reset wait (HTTP " + pr.status + ", retryAt " + pr.retryAt + ")");
    await step.sleepUntil("curtain-github-rate-limit-reset", new Date(pr.retryAt));
  }
  const qa = await step.do("read-curtain-qa-evidence", retry, async () => {
    let pages = 0;
    for await (const page of commentPages(taskId, env.CLICKUP_READ_TOKEN, fetcher)) {
      for (const comment of page) {
        const lines = comment.comment_text?.replace(/\r\n/g, "\n").split("\n") || [];
        const evidence = lines.find(line => line.startsWith("TestERP curtain QA: "));
        if (evidence && /^\d+$/.test(String(comment.id))) {
          return { id: String(comment.id), summary: evidence.slice(0, 600) };
        }
      }
      if (++pages >= 5) break;
    }
    return null;
  });
  const verdict = {
    ...job, intakeDigest, state: "verified", runtime: "Cloudflare Workflows",
    reference: "Curtain importer release readiness", receipts: qa ? [{ id: qa.id }] : [],
    evidence: { pr, qa },
    next: [
      pr.url + " is " + pr.state + (pr.draft ? " (draft)" : "") + " at " + pr.head + ".",
      qa ? qa.summary + " https://app.clickup.com/t/" + taskId + "?comment=" + qa.id
        : "A current TestERP curtain QA result is missing from the originating task.",
      "Release readiness requires the QA owner to confirm the native import, saved motor and control quantities, and matching manufacturing BOM against the PR head.",
    ].join(" "),
  };
  const saved = await step.do("persist-curtain-readiness", retry, async () => {
    await ledger.record(job.jobId, intakeDigest, verdict);
    const stored = await ledger.read(job.jobId);
    if (stored?.digest !== intakeDigest || JSON.stringify(stored.result) !== JSON.stringify(verdict)) {
      throw new Error("Curtain readiness outcome failed durable readback");
    }
    return stored.result;
  });
  return project(saved, taskId, env.CLICKUP_PROJECTION_TOKEN, ledger, step, fetcher);
}

