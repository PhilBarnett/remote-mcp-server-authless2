export function validateTarget(job, instanceId, allowed) {
  if (typeof job?.jobId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(job.jobId) || job.jobId !== instanceId) {
    throw new Error("Mismatched job identity");
  }
  if (typeof job.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(job.repo) || !allowed.includes(job.repo)) {
    throw new Error("Repository outside the assignment's authority");
  }
  if (!Number.isSafeInteger(job.pr) || job.pr <= 0) throw new Error("Invalid pull request number");
}

export function comparePullRequest(assignment, report, source) {
  const url = "https://github.com/" + assignment.repo + "/pull/" + assignment.pr;
  if (source.html_url !== url || source.number !== assignment.pr || typeof source.merged !== "boolean") {
    throw new Error("Independent source returned a different or incomplete pull request");
  }
  if (source.merged && (!/^[0-9a-f]{40}$/.test(source.merge_commit_sha) || !source.merged_at)) {
    throw new Error("Independent source lacks merge evidence");
  }
  if (!report || report.jobId !== assignment.jobId || report.attempt !== assignment.attempt ||
      report.url !== url || report.pr !== assignment.pr || report.repo !== assignment.repo) {
    return "wrong_assignment";
  }
  // GitHub can expose a tentative merge SHA on an unmerged PR. It is never
  // evidence of a merge. Only report a merge commit on a positively merged PR.
  if (report.merged !== source.merged || report.mergeCommit !== (source.merged ? source.merge_commit_sha : null)) {
    return "wrong_merge_evidence";
  }
  return "verified";
}

export async function inspectPullRequest(job, instanceId, allowed, step, worker, github) {
  validateTarget(job, instanceId, allowed);
  const attempts = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const assignment = { jobId: job.jobId, repo: job.repo, pr: job.pr, attempt };
    let report;
    try {
      report = await step.do("dispatch-readonly-" + attempt, {
        retries: { limit: 0, delay: "1 second" }, timeout: "3 minutes",
      }, () => worker(assignment));
    } catch {
      // The service may have accepted the assignment before disappearing.
      // With no provider idempotency/run handle, a second call is unsafe.
      return { jobId: job.jobId, state: "blocked", attempts: [...attempts, { attempt, check: "worker_dispatch_unconfirmed" }],
        owner: "ChatGPT Work", runtime: null, automaticRedispatch: false, responseWindow: "3 minutes",
        next: "Reconcile the existing worker execution and stored evidence before authorizing any new dispatch" };
    }
    const check = await step.do("verify-from-github-" + attempt, {
      retries: { limit: 2, delay: "2 seconds", backoff: "exponential" }, timeout: "1 minute",
    }, async () => comparePullRequest(assignment, report, await github(job)));
    attempts.push({ attempt, check });
    if (check === "verified") return { jobId: job.jobId, state: "verified", attempts, evidence: report };
  }
  return { jobId: job.jobId, state: "blocked", attempts, owner: "ChatGPT Work",
    next: "Inspect the worker assignment and source mismatch before another dispatch" };
}
