import assert from 'node:assert/strict';
import test from 'node:test';
import { readCurtainGithubPullRequest } from '../src/tools/curtain-github-read.ts';

const pr = { html_url: 'https://github.com/PhilBarnett/BmIdempiere/pull/29', number: 29,
  state: 'open', draft: true, merged: false, head: { sha: 'a'.repeat(40) }, body: 'not needed' };

test('issues a repository-scoped read-only token and returns no credentials', async () => {
  const calls = [];
  const result = await readCurtainGithubPullRequest(async () => 'app-jwt', '160530258', async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.redirect, 'manual');
    if (calls.length === 1) {
      assert.equal(url, 'https://api.github.com/app/installations/160530258/access_tokens');
      assert.equal(options.headers.Authorization, 'Bearer app-jwt');
      assert.deepEqual(JSON.parse(options.body), { repository_ids: [1359135665], permissions: { pull_requests: 'read' } });
      return Response.json({ token: 'installation-secret' });
    }
    assert.equal(url, 'https://api.github.com/repos/PhilBarnett/BmIdempiere/pulls/29');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer installation-secret');
    return Response.json(pr, { headers: { 'x-ratelimit-remaining': '4999', Authorization: 'never-return' } });
  });
  assert.equal(calls.length, 2);
  assert.equal(result.record.head.sha, pr.head.sha);
  assert.equal(result.authentication, 'github_app_installation');
  assert.equal(result.record.body, undefined);
  assert.doesNotMatch(JSON.stringify(result), /installation-secret|app-jwt|never-return/);
});

test('missing repository access fails closed without leaking the provider body', async () => {
  let calls = 0;
  await assert.rejects(readCurtainGithubPullRequest(async () => 'jwt', '160530258', async () => {
    calls++;
    return Response.json({ message: 'sensitive diagnostic' }, { status: 422 });
  }), /cannot issue existing-installation read-only access \(HTTP 422\)/);
  assert.equal(calls, 1);
});

test('authenticated rate-limit diagnostics are retained without response body', async () => {
  let calls = 0;
  const result = await readCurtainGithubPullRequest(async () => 'jwt', '160530258', async () => {
    if (++calls === 1) return Response.json({ token: 'secret' });
    return new Response('private provider body', { status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1796223600', 'x-github-request-id': 'ABC:12' } });
  });
  assert.equal(result.status, 403);
  assert.equal(result.headers['x-ratelimit-remaining'], '0');
  assert.equal(result.record, null);
  assert.doesNotMatch(JSON.stringify(result), /private provider body|secret/);
});

test('wrong installation and wrong PR identity are rejected', async () => {
  await assert.rejects(readCurtainGithubPullRequest(async () => 'jwt', 'other', async () => { throw Error('should not fetch'); }), /Unexpected/);
  let calls = 0;
  await assert.rejects(readCurtainGithubPullRequest(async () => 'jwt', '160530258', async () => {
    return Response.json(++calls === 1 ? { token: 'secret' } : { ...pr, number: 30 });
  }), /identity or state/);
});
