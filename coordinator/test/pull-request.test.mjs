import assert from "node:assert/strict";
import test from "node:test";
import { comparePullRequest, inspectPullRequest } from "../pull-request.mjs";

const job = { jobId: "pr-commissioning", repo: "Example/project", pr: 12 };
const assignment = { ...job, attempt: 1 };
const url = "https://github.com/Example/project/pull/12";
const commit = "a".repeat(40);
const source = { html_url: url, number: 12, merged: true, merge_commit_sha: commit, merged_at: "2026-11-25T06:00:00Z" };
const valid = { ...assignment, url, merged: true, mergeCommit: commit };
const step = { do: (_name, _options, run) => run() };

test("a worker's plausible but different commit never advances a merged PR", () => {
  assert.equal(comparePullRequest(assignment, { ...valid, mergeCommit: "b".repeat(40) }, source), "wrong_merge_evidence");
});
test("an inconsistent independent source cannot verify a worker", () => {
  assert.throws(() => comparePullRequest(assignment, valid, { ...source, number: 9 }), /Independent source/);
});
test("two returns for the wrong pull request leave an owned blocker", async () => {
  let reads = 0;
  const result = await inspectPullRequest(job, job.jobId, [job.repo], step,
    async a => ({ ...valid, ...a, pr: 13 }), async () => { reads++; return source; });
  assert.equal(reads, 2);
  assert.equal(result.state, "blocked");
  assert.deepEqual(result.attempts.map(a => a.check), ["wrong_assignment", "wrong_assignment"]);
  assert.equal(result.owner, "ChatGPT Work");
  assert.match(result.next, /mismatch/);
});
test("a repository outside the allowlist cannot reach a worker", async () => {
  const unexpected = () => assert.fail("unapproved service call");
  await assert.rejects(inspectPullRequest(job, job.jobId, [], step, unexpected, unexpected), /outside/);
});
test("a disappeared worker produces an owned blocker without a second dispatch", async () => {
  let posts=0;
  const result=await inspectPullRequest(job,job.jobId,[job.repo],step,
    async()=>{posts++;throw Error('service disconnected');},()=>assert.fail('No worker evidence to verify'));
  assert.equal(posts,1);assert.equal(result.state,'blocked');assert.equal(result.owner,'ChatGPT Work');
  assert.equal(result.runtime,null);assert.equal(result.automaticRedispatch,false);
  assert.equal(result.attempts[0].check,'worker_dispatch_unconfirmed');
});
