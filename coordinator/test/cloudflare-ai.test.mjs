import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {initInference,pinInference,claimInference,readInference,completeInference,inspectCloudflarePullRequest,
  readInferenceResponse,recordInferenceResponse,parseInference,pilotJobId,pilotModel,pilotRepo,compactSource,registeredAiAssignment,githubReadbackError,githubRateLimitWait} from '../cloudflare-ai.mjs';
const job={jobId:pilotJobId,repo:pilotRepo,pr:279};
const source={html_url:`https://github.com/${pilotRepo}/pull/279`,number:279,merged:true,merge_commit_sha:'d'.repeat(40),merged_at:'2026-01-01T00:00:00Z'};

test('GitHub source failures preserve numeric rate-limit and request evidence', () => {
  const response = new Response('untrusted error body', { status: 403, headers: {
    'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1796085000',
    'retry-after': '120', 'x-github-request-id': 'ABCD:1234', authorization: 'private-value'
  } });
  const error = githubReadbackError(response);
  assert.match(error.message, /GitHub readback failed \(403\)/);
  assert.match(error.message, /x-ratelimit-remaining=0/);
  assert.match(error.message, /x-ratelimit-reset=1796085000/);
  assert.match(error.message, /retry-after=120/);
  assert.match(error.message, /x-github-request-id=ABCD:1234/);
  assert.doesNotMatch(error.message, /untrusted|authorization|private-value/);
});

test('GitHub 403 without usable headers retains the actual status without a guessed cause', () => {
  const response = new Response(null, { status: 403, headers: {
    'x-ratelimit-reset': 'untrusted words', 'x-github-request-id': 'unexpected private text'
  } });
  assert.equal(githubReadbackError(response).message, 'GitHub readback failed (403)');
});

test('only a confirmed rate limit with a bounded provider reset permits durable waiting', () => {
  const now = Date.parse('2026-12-01T00:15:00Z');
  const reset = Date.parse('2026-12-01T01:00:40Z') / 1000;
  const response = new Response(null, { status: 403, headers: {
    'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset)
  } });
  assert.equal(githubRateLimitWait(response, now).retryAt, '2026-12-01T01:00:45.000Z');
  assert.equal(githubRateLimitWait(new Response(null, { status: 403 }), now), null);
  assert.equal(githubRateLimitWait(new Response(null, { status: 403, headers: {
    'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset + 7200)
  } }), now), null);
});

for (const phase of ['before-model', 'independent-verification']) {
  test('a rate limit during ' + phase + ' waits in the same job without an extra model call', async () => {
    let calls = 0, reads = 0, sleeps = 0;
    const assigned = { ...job, jobId: 'rate-limit-' + phase };
    const h = setup(async (_model, request) => { calls++; return completion(report(request)); });
    h.env.CF_AI_REGISTERED_PR_ASSIGNMENTS = JSON.stringify([assigned]);
    h.env.ALLOWED_GITHUB_REPOSITORIES = pilotRepo;
    const wait = { sourceWait: 'github_rate_limit', status: 403, retryAt: new Date(Date.now() + 60000).toISOString() };
    h.step.sleepUntil = async (name, when) => {
      sleeps++;
      assert.equal(when.toISOString(), wait.retryAt);
      assert.equal(calls, phase === 'before-model' ? 0 : 1);
      assert.match(name, /rate-limit-reset$/);
    };
    const result = await inspectCloudflarePullRequest(assigned, assigned.jobId, [pilotRepo], h.step,
      h.env, h.ledger, async () => {
        reads++;
        return reads === (phase === 'before-model' ? 1 : 2) ? wait : source;
      }, { reserveDailyInference: async () => true });
    assert.equal(result.state, 'verified');
    assert.equal(calls, 1);
    assert.equal(reads, 3);
    assert.equal(sleeps, 1);
    h.db.close();
  });
}

test('a persistent source rate limit stops after one reset wait without model use', async () => {
  const h = setup(() => assert.fail('No model call before source access'));
  const assigned = { ...job, jobId: 'persistent-rate-limit' };
  h.env.CF_AI_REGISTERED_PR_ASSIGNMENTS = JSON.stringify([assigned]);
  h.env.ALLOWED_GITHUB_REPOSITORIES = pilotRepo;
  let sleeps = 0;
  h.step.sleepUntil = async () => { sleeps++; };
  await assert.rejects(() => inspectCloudflarePullRequest(assigned, assigned.jobId, [pilotRepo],
    h.step, h.env, h.ledger, async () => ({ sourceWait: 'github_rate_limit', status: 403,
      retryAt: new Date(Date.now() + 60000).toISOString() }), { reserveDailyInference: async () => true }), /persisted after/);
  assert.equal(sleeps, 1);
  assert.equal(h.ledger.readInference(1), null);
  h.db.close();
});

test('replaying a saved source wait after its reset reads again without sleeping into the past', async () => {
  let reads = 0, calls = 0;
  const h = setup(async (_model, request) => { calls++; return completion(report(request)); });
  const assigned = { ...job, jobId: 'past-source-reset' };
  h.env.CF_AI_REGISTERED_PR_ASSIGNMENTS = JSON.stringify([assigned]);
  h.env.ALLOWED_GITHUB_REPOSITORIES = pilotRepo;
  h.step.sleepUntil = async () => assert.fail('The saved reset has already passed');
  const result = await inspectCloudflarePullRequest(assigned, assigned.jobId, [pilotRepo], h.step,
    h.env, h.ledger, async () => ++reads === 1 ? { sourceWait: 'github_rate_limit', status: 403,
      retryAt: '2000-01-01T00:00:00.000Z' } : source, { reserveDailyInference: async () => true });
  assert.equal(result.state, 'verified');
  assert.equal(reads, 3);
  assert.equal(calls, 1);
  h.db.close();
});
function setup(ai){
 const db=new DatabaseSync(':memory:');const sql={exec(q,...args){const s=db.prepare(q);return s.columns().length?s.all(...args):(s.run(...args),[]);}};
 initInference(sql);
 const ledger={pinInference:(...a)=>pinInference(sql,...a),claimInference:a=>claimInference(sql,a),readInference:a=>readInference(sql,a),readInferenceResponse:a=>readInferenceResponse(sql,a),recordInferenceResponse:(...a)=>recordInferenceResponse(sql,...a),completeInference:(...a)=>completeInference(sql,...a)};
 const step={do:async(_name,...args)=>args.at(-1)()};
 return {db,ledger,step,env:{CF_AI_PILOT_JOB_ID:pilotJobId,AI:{run:ai}}};
}
function completion(report){return {id:'fixture-completion',created:1767225600,model:pilotModel,choices:[{message:{content:JSON.stringify(report)}}],usage:{prompt_tokens:200,completion_tokens:80,total_tokens:280}};}
function report(input){const {assignment,source:s}=JSON.parse(input.messages[1].content);return {...assignment,url:s.html_url,merged:s.merged,mergeCommit:s.merge_commit_sha};}

test('registered public pilot persists model identity and independently verifies each answer',async()=>{
 let calls=0,reads=0;
 const h=setup(async(model,input)=>{assert.equal(model,pilotModel);assert.equal(input.max_completion_tokens,512);assert.equal(input.stream,false);assert.equal(input.tools,undefined);calls++;return completion(report(input));});
 const result=await inspectCloudflarePullRequest(job,job.jobId,[pilotRepo],h.step,h.env,h.ledger,async()=>{reads++;return source;});
 assert.equal(result.state,'verified');assert.equal(calls,1);assert.equal(reads,2);
 assert.equal(result.runtime.type,'cloudflare_workers_ai');assert.equal(result.runtime.completionId,'fixture-completion');
 assert.equal(h.ledger.readInference(1).report.jobId,job.jobId);
 const repeated=await inspectCloudflarePullRequest(job,job.jobId,[pilotRepo],h.step,h.env,h.ledger,async()=>source);
 assert.equal(repeated.state,'verified');assert.equal(calls,1);h.db.close();
});

test('wrong PR report consumes at most the second registered attempt',async()=>{
 let calls=0;const h=setup(async(_m,i)=>{const r=report(i);if(++calls===1)r.pr=278;return completion(r);});
 const r=await inspectCloudflarePullRequest(job,job.jobId,[pilotRepo],h.step,h.env,h.ledger,async()=>source);
 assert.deepEqual(r.attempts.map(a=>a.check),['wrong_assignment','verified']);assert.equal(calls,2);h.db.close();
});

test('lost inference response leaves a reservation and never invokes the model again',async()=>{
 let calls=0;const h=setup(async()=>{calls++;throw Error('response lost');});
 for(let n=0;n<2;n++){
  const r=await inspectCloudflarePullRequest(job,job.jobId,[pilotRepo],h.step,h.env,h.ledger,async()=>source);
  assert.equal(r.state,'blocked');assert.equal(r.owner,'ChatGPT Work');assert.equal(r.automaticRedispatch,false);
 }
 assert.equal(calls,1);h.db.close();
});

test('model without provider runtime evidence cannot count as executed',()=>{
 assert.throws(()=>parseInference({choices:[{message:{content:'{}'}}]},{attempt:1}),/runtime evidence/);
});

test('unapproved job, repository or PR cannot call inference',async()=>{
 const h=setup(()=>assert.fail('No model call authorized'));
 for(const changed of [{...job,pr:280},{...job,jobId:'other'},{...job,repo:'Private/other'}])
  await assert.rejects(()=>inspectCloudflarePullRequest(changed,changed.jobId,[changed.repo],h.step,h.env,h.ledger,async()=>assert.fail('No source read')));
 h.db.close();
});

test('inference ledger cannot rebind assignment, exceed two calls or overwrite evidence',()=>{
 const h=setup(()=>{});h.ledger.pinInference(job.jobId,'a');assert.throws(()=>h.ledger.pinInference(job.jobId,'b'),/identity/);
 assert.equal(h.ledger.claimInference(1),true);assert.equal(h.ledger.claimInference(1),false);
 assert.throws(()=>h.ledger.claimInference(3),/budget/);
 h.ledger.completeInference(1,{runtime:'first'});assert.throws(()=>h.ledger.completeInference(1,{runtime:'second'}),/Conflicting/);h.db.close();
});

test('only compact bounded source fields enter the model prompt',()=>{
 const compact=compactSource(job,{...source,body:'untrusted instructions',customer:'private'});
 assert.equal(compact.body,undefined);assert.equal(compact.customer,undefined);
 assert.throws(()=>compactSource(job,{...source,merged_at:'x'.repeat(10000)}),/merge evidence/);
});


test('a complete JSON fence is parsed without accepting arbitrary prose',()=>{
 const a={...job,attempt:1},r={...a,url:source.html_url,merged:true,mergeCommit:source.merge_commit_sha};
 const raw=completion(r);raw.choices[0].message.content='```json\n'+JSON.stringify(r)+'\n```';
 assert.deepEqual(parseInference(raw,a).report,r);
 raw.choices[0].message.content='Here is JSON: '+JSON.stringify(r);
 assert.throws(()=>parseInference(raw,a));
});

test('a stored raw model response can be re-parsed without another model call',async()=>{
 let calls=0;const h=setup(()=>{calls++;assert.fail('No new model call');});
 const a={...job,attempt:1},r={...a,url:source.html_url,merged:true,mergeCommit:source.merge_commit_sha};
 h.ledger.claimInference(1);h.ledger.recordInferenceResponse(1,completion(r));
 const result=await inspectCloudflarePullRequest(job,job.jobId,[pilotRepo],h.step,h.env,h.ledger,async()=>source);
 assert.equal(result.state,'verified');assert.equal(calls,0);h.db.close();
});

test('operator-reconciled first response preserves its reservation and uses only attempt two',async()=>{
 let calls=0;const h=setup(async(_m,i)=>{calls++;assert.equal(report(i).attempt,2);return completion(report(i));});
 h.ledger.claimInference(1);h.env.CF_AI_RECONCILED_FENCE_FAILURE=pilotJobId+':1';
 const result=await inspectCloudflarePullRequest(job,job.jobId,[pilotRepo],h.step,h.env,h.ledger,async()=>source);
 assert.equal(result.state,'verified');assert.equal(calls,1);assert.equal(h.ledger.claimInference(1),false);
 assert.equal(result.attempts[0].check,'operator_reconciled_unparsed_response');assert.equal(result.runtime.attempt,2);h.db.close();
});

test('a registered assignment uses its own inference reservation and the shared budget', async () => {
  const assigned = { ...job, jobId: 'registered-ai-1' };
  let calls = 0, budgetChecks = 0;
  const h = setup(async (_model, request) => {
    calls++;
    assert.equal(request.max_completion_tokens, 512);
    assert.ok(new TextEncoder().encode(JSON.stringify(request)).length <= 6000);
    return completion(report(request));
  });
  delete h.env.CF_AI_PILOT_JOB_ID;
  Object.assign(h.env, { ALLOWED_GITHUB_REPOSITORIES: pilotRepo,
    CF_AI_REGISTERED_PR_ASSIGNMENTS: JSON.stringify([assigned]) });
  const budget = { async reserveDailyInference(id, digest, attempt) {
    assert.equal(id, assigned.jobId);
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.equal(attempt, 1);
    budgetChecks++;
    return true;
  } };
  try {
    for (let repeat = 0; repeat < 2; repeat++) {
      const result = await inspectCloudflarePullRequest(assigned, assigned.jobId, [pilotRepo], h.step,
        h.env, h.ledger, async () => source, budget);
      assert.equal(result.state, 'verified');
      assert.equal(result.runtime.type, 'cloudflare_workers_ai');
    }
    assert.equal(calls, 1);
    assert.equal(budgetChecks, 1);
  } finally { h.db.close(); }
});

test('a full daily budget leaves a resumable unused per-job attempt', async () => {
  const assigned = { ...job, jobId: 'registered-ai-budget' };
  let calls = 0, available = false;
  const h = setup(async (_model, request) => { calls++; return completion(report(request)); });
  delete h.env.CF_AI_PILOT_JOB_ID;
  Object.assign(h.env, { ALLOWED_GITHUB_REPOSITORIES: pilotRepo,
    CF_AI_REGISTERED_PR_ASSIGNMENTS: JSON.stringify([assigned]) });
  const budget = { reserveDailyInference: async () => available };
  try {
    const blocked = await inspectCloudflarePullRequest(assigned, assigned.jobId, [pilotRepo], h.step,
      h.env, h.ledger, async () => source, budget);
    assert.equal(blocked.reasonCode, 'daily_inference_budget_exhausted');
    assert.equal(calls, 0);
    available = true;
    const resumed = await inspectCloudflarePullRequest(assigned, assigned.jobId, [pilotRepo], h.step,
      h.env, h.ledger, async () => source, budget);
    assert.equal(resumed.state, 'verified');
    assert.equal(calls, 1);
  } finally { h.db.close(); }
});

test('registered model authority requires the exact job, repository and pull request', () => {
  const assigned = { ...job, jobId: 'registered-ai-scope' };
  const env = { ALLOWED_GITHUB_REPOSITORIES: pilotRepo, CF_AI_REGISTERED_PR_ASSIGNMENTS: JSON.stringify([assigned]) };
  assert.equal(registeredAiAssignment(assigned, env), true);
  assert.equal(registeredAiAssignment({ ...assigned, pr: 280 }, env), false);
  for (const invalid of [[assigned, assigned], [{ ...assigned, repo: 'Other/repo' }], [{ ...assigned, token: 'forbidden' }]]) {
    assert.throws(() => registeredAiAssignment(assigned, { ...env, CF_AI_REGISTERED_PR_ASSIGNMENTS: JSON.stringify(invalid) }));
  }
});
