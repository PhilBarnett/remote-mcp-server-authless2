import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { supervisedSteps, initIncidents, saveIncident, listIncidents } from '../supervision.mjs';
import { observationKey } from '../coordinator.mjs';
import { project } from '../projection.mjs';
import { classify } from '../receipt.mjs';
import { assignment, receipt } from './fixture.mjs';

function harness(onEvent) {
  const db = new DatabaseSync(':memory:');
  const sql = { exec(query, ...args) { const stmt=db.prepare(query); return stmt.columns().length ? stmt.all(...args) : (stmt.run(...args), []); } };
  initIncidents(sql);
  const cache=new Map(), trace=[];
  const ledger={saveIncident: i=>saveIncident(sql,i),incidents:()=>listIncidents(sql)};
  const step={async do(name,...args){
    if(cache.has(name)){const c=cache.get(name);if(c.error)throw c.error;return c.value;}
    const work=args.at(-1), limit=typeof args[0]==='object'?(args[0].retries?.limit??0):0;
    for(let n=0;n<=limit;n++){
      trace.push({name,attempt:n+1});
      try{const value=await work();cache.set(name,{value});return value;}
      catch(error){if(n===limit){cache.set(name,{error});throw error;}}
    }
  },async waitForEvent(name,options){trace.push({wait:name,...options});return onEvent(ledger.incidents().at(-1));},sleep(){}};
  const job={...assignment(),failureRecovery:'operator-event'};
  return {ledger,step,job,trace,db,wrap:()=>supervisedSteps(job,job.jobId,{FAILURE_RECOVERY_JOB_ID:job.jobId},step,ledger)};
}
const eventFor=i=>({payload:{jobId:i.jobId,digest:i.digest,incidentId:i.id,decision:'retry'}});

test('transient outage recovers within bounded retries without escalation',async()=>{
  const h=harness(()=>assert.fail('Unexpected escalation'));let calls=0;
  const wrapped=await h.wrap();
  assert.equal(await wrapped.do('inspect-'+await observationKey(h.job),{retries:{limit:3}},()=>{if(++calls<3)throw Error('503');return 'verified';}),'verified');
  assert.equal(calls,3);assert.deepEqual(h.ledger.incidents(),[]);h.db.close();
});

test('persistent permission failure yields one owned incident and resumes only matching job',async()=>{
  let restored=false;
  const h=harness(i=>{assert.equal(i.state,'blocked');assert.equal(i.owner,'ChatGPT Work');restored=true;return eventFor(i);});
  const wrapped=await h.wrap();let calls=0;
  const result=await wrapped.do('inspect-'+await observationKey(h.job),{retries:{limit:3}},()=>{calls++;if(!restored)throw Error('403 private-token-DO-NOT-STORE');return 'verified';});
  assert.equal(result,'verified');assert.equal(calls,5);assert.equal(h.ledger.incidents().length,1);
  assert.equal(h.ledger.incidents()[0].state,'resolved');assert.ok(!JSON.stringify(h.ledger.incidents()).includes('DO-NOT-STORE'));
  assert.equal(h.trace.filter(t=>t.wait).length,1);h.db.close();
});

test('wrong recovery identity cannot resume a blocked operation',async()=>{
  const h=harness(i=>({payload:{...eventFor(i).payload,digest:'wrong'}}));const wrapped=await h.wrap();let calls=0;
  await assert.rejects(()=>wrapped.do('publish-project-state',{retries:{limit:0}},()=>{calls++;throw Error('403');}),/does not match/);
  assert.equal(calls,1);assert.equal(h.ledger.incidents()[0].state,'blocked');h.db.close();
});

test('lost target acknowledgement reconciles existing effect without a second POST',async()=>{
  const h=harness(()=>assert.fail('Unexpected escalation'));const wrapped=await h.wrap();let posts=0,claimed=false;const comments=[];
  const ledger={reserveProjection(){if(claimed)return false;claimed=true;return true;}};
  const fetcher=async(_url,opts)=>{if(opts.method==='POST'){posts++;comments.push({id:'301',comment_text:JSON.parse(opts.body).comment_text});throw Error('lost acknowledgement');}return Response.json({comments});};
  const result=await project(classify(h.job,[receipt]),'qa-project','fixture',ledger,wrapped,fetcher);
  assert.equal(result.projection.commentId,'301');assert.equal(posts,1);assert.deepEqual(h.ledger.incidents(),[]);h.db.close();
});

test('even an operator retry cannot repeat an uncertain target write',async()=>{
  let events=0;const h=harness(i=>{events++;return eventFor(i);});const wrapped=await h.wrap();let posts=0,claimed=false;
  const ledger={reserveProjection(){if(claimed)return false;claimed=true;return true;}};
  const fetcher=async(_url,opts)=>{if(opts.method==='POST'){posts++;return new Response(null,{status:503});}return Response.json({comments:[]});};
  await assert.rejects(()=>project(classify(h.job,[receipt]),'qa-project','fixture',ledger,wrapped,fetcher),/budget exhausted/);
  assert.equal(posts,1);assert.equal(events,2);assert.equal(h.ledger.incidents().length,1);assert.equal(h.ledger.incidents()[0].failedCycles,3);h.db.close();
});

test('a disappeared worker on a non-idempotent service is never redispatched',async()=>{
  const h=harness(()=>assert.fail('Unsafe dispatch must not be resumed'));const wrapped=await h.wrap();let posts=0;
  await assert.rejects(()=>wrapped.do('dispatch-readonly-1',{retries:{limit:0}},()=>{posts++;throw Error('Worker disappeared');}),/disappeared/);
  assert.equal(posts,1);assert.deepEqual(h.ledger.incidents(),[]);h.db.close();
});

test('recovery is disabled unless the exact job is registered',async()=>{
  const h=harness(()=>{});
  assert.equal(await supervisedSteps(assignment(),h.job.jobId,{},h.step,h.ledger),h.step);
  await assert.rejects(()=>supervisedSteps(h.job,h.job.jobId,{},h.step,h.ledger),/Unregistered/);h.db.close();
});

test('standing policy supervises future authorised jobs without a per-job switch',async()=>{
  let restored=false;
  const h=harness(i=>{restored=true;return eventFor(i);});
  const job=assignment();
  const wrapped=await supervisedSteps(job,job.jobId,{RECEIPT_RECOVERY_POLICY:'operator-event'},h.step,h.ledger);
  let calls=0;
  assert.equal(await wrapped.do('inspect-'+await observationKey(job),{retries:{limit:3}},()=>{calls++;if(!restored)throw Error('ClickUp comment read failed (403)');return 'verified';}),'verified');
  assert.equal(calls,5);assert.equal(h.ledger.incidents()[0].state,'resolved');h.db.close();
});

test('payloads cannot disable a standing policy or resume a different instance',async()=>{
  const h=harness(()=>assert.fail());const env={RECEIPT_RECOVERY_POLICY:'operator-event'};
  for(const failureRecovery of [false,null,'disabled'])await assert.rejects(()=>supervisedSteps({...assignment(),failureRecovery},h.job.jobId,env,h.step,h.ledger),/Unregistered/);
  await assert.rejects(()=>supervisedSteps(assignment(),'different',env,h.step,h.ledger),/Unregistered/);
  await assert.rejects(()=>supervisedSteps(assignment(),h.job.jobId,{RECEIPT_RECOVERY_POLICY:'unlimited'},h.step,h.ledger),/Unsupported/);h.db.close();
});

test('alert delivery failure is retained without disguising successful job recovery',async()=>{
 let restored=false,sends=0;
 const h=harness(i=>{assert.equal(i.notification.state,'delivery_unconfirmed');restored=true;return eventFor(i);});
 const wrapped=await supervisedSteps(h.job,h.job.jobId,{FAILURE_RECOVERY_JOB_ID:h.job.jobId},h.step,h.ledger,
  {send:async()=>{sends++;throw Error('private credential error');},resolve:async()=>{throw Error('alert channel unavailable');}});
 const result=await wrapped.do('inspect-'+await observationKey(h.job),{retries:{limit:0}},()=>{if(!restored)throw Error('403');return 'verified';});
 assert.equal(result,'verified');assert.equal(sends,1);const i=h.ledger.incidents()[0];assert.equal(i.state,'resolved');
 assert.equal(i.notification.state,'resolution_unconfirmed');assert.ok(!JSON.stringify(i).includes('private credential'));h.db.close();
});
