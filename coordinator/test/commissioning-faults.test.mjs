import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { observationKey } from '../coordinator.mjs';
import { project } from '../projection.mjs';
import { commissioningRegistration, initCommissioningFaults, claimCommissioningFault, recordLostAcknowledgement, readCommissioningFaults, commissioningAdapters } from '../commissioning-faults.mjs';

function harness() {
  const db = new DatabaseSync(':memory:');
  const sql = { exec(q, ...a) { const s=db.prepare(q); return s.columns().length ? s.all(...a) : (s.run(...a), []); } };
  initCommissioningFaults(sql);
  const ledger = { claimCommissioningFault: (...a)=>claimCommissioningFault(sql,...a), recordLostAcknowledgement: (...a)=>recordLostAcknowledgement(sql,...a), readCommissioningFaults: ()=>readCommissioningFaults(sql) };
  return { db, sql, ledger };
}
async function assigned(mode='transient-source') {
  const job={jobId:'bm-stage5-hosted-'+(mode==='transient-source'?'transient':'lost-ack')+'-test',taskId:'14ym01uz1hf',reference:'BM-S1-C-3YBM6CGI',commissioningFault:mode};
  const digest=await observationKey(job), now=Date.now();
  const env={ALLOWED_CLICKUP_TASK_IDS:job.taskId,CLICKUP_PROJECTION_TASK_ID:'14ym01uz1g2',HOSTED_FAULT_REGISTRATION:JSON.stringify({opensAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+10000).toISOString(),jobs:[{jobId:job.jobId,digest,mode}]})};
  return {job,env,now,digest,registration:await commissioningRegistration(job,job.jobId,env,now)};
}
test('ordinary jobs bypass commissioning registration and make no fault claims',async()=>{
  assert.equal(await commissioningRegistration({jobId:'ordinary'},'ordinary',{}),null);
  const adapters=commissioningAdapters(null,{claimCommissioningFault:()=>assert.fail()});
  assert.equal(await adapters.read(async()=>42),42);
});
test('fault registration enforces exact input digest, job, source and target',async()=>{
  const {job,env,now}=await assigned();
  await assert.rejects(()=>commissioningRegistration(job,job.jobId,{},now),/not registered/);
  await assert.rejects(()=>commissioningRegistration({...job,extra:true},job.jobId,env,now),/does not match/);
  for (const changed of [{...job,taskId:'other'},{...job,reference:'other'},{...job,failureRecovery:'operator-event'}]) await assert.rejects(()=>commissioningRegistration(changed,job.jobId,env,now),/Unapproved/);
  await assert.rejects(()=>commissioningRegistration(job,job.jobId,{...env,CLICKUP_PROJECTION_TASK_ID:'other'},now),/Unapproved/);
});
test('expired, future, oversized and duplicate registrations are refused',async()=>{
  const {job,env,now}=await assigned();const reg=JSON.parse(env.HOSTED_FAULT_REGISTRATION);
  for(const updated of [{...reg,expiresAt:new Date(now-500).toISOString()},{...reg,opensAt:new Date(now+1000).toISOString()},{...reg,expiresAt:new Date(now+3600001).toISOString()}]) await assert.rejects(()=>commissioningRegistration(job,job.jobId,{...env,HOSTED_FAULT_REGISTRATION:JSON.stringify(updated)},now),/Invalid or expired/);
  reg.jobs.push(reg.jobs[0]);await assert.rejects(()=>commissioningRegistration(job,job.jobId,{...env,HOSTED_FAULT_REGISTRATION:JSON.stringify(reg)},now),/does not match/);
});
test('durable source counter injects exactly two failures before a real read',async()=>{
  const h=harness();const {registration}=await assigned();let reads=0;
  for(let i=0;i<2;i++)await assert.rejects(()=>commissioningAdapters(registration,h.ledger).read(()=>++reads),/injected transient/);
  assert.equal(await commissioningAdapters(registration,h.ledger).read(()=>++reads),1);
  assert.equal(reads,1);assert.equal(h.ledger.readCommissioningFaults()[0].calls,3);h.db.close();
});
test('persistent policy exercise exhausts one retry cycle before allowing a source read',async()=>{
  const h=harness();const registration={mode:'persistent-source-once',digest:'a'.repeat(64)};let reads=0;
  const adapter=commissioningAdapters(registration,h.ledger);
  for(let i=0;i<4;i++)await assert.rejects(()=>adapter.read(()=>++reads),/injected persistent/);
  assert.equal(reads,0);assert.equal(await adapter.read(()=>++reads),1);assert.equal(h.ledger.readCommissioningFaults()[0].calls,5);h.db.close();
});
test('lost accepted acknowledgement exercises production reconciliation without another POST',async()=>{
  const h=harness();const {job,registration}=await assigned('lost-projection-ack');const comments=[];let posts=0,claims=0;
  h.ledger.reserveProjection=()=>++claims===1;
  const fetcher=async(_url,options)=>{
    if(options.method==='POST'){posts++;comments.push({id:'7101',date:String(Date.now()),comment_text:JSON.parse(options.body).comment_text});return Response.json({id:'7101'});}
    return Response.json({comments});
  };
  const step={async do(_n,...a){for(let i=0;;i++)try{return await a.at(-1)();}catch(e){if(i>=(a[0]?.retries?.limit??0))throw e;}}};
  const verdict={jobId:job.jobId,taskId:job.taskId,reference:job.reference,state:'missed_dispatch',next:'Investigate',receipts:[]};
  const result=await project(verdict,'14ym01uz1g2','fixture-token',h.ledger,step,commissioningAdapters(registration,h.ledger,fetcher).fetch);
  assert.equal(result.projection.commentId,'7101');assert.equal(posts,1);assert.equal(claims,1);
  const fault=h.ledger.readCommissioningFaults()[0];assert.equal(fault.calls,1);assert.equal(fault.evidence.commentId,'7101');assert.equal(fault.evidence.httpStatus,200);h.db.close();
});
test('fault transport refuses another destination before sending credentials',async()=>{
  const h=harness();const {registration}=await assigned('lost-projection-ack');
  const adapter=commissioningAdapters(registration,h.ledger,()=>assert.fail());
  await assert.rejects(()=>adapter.fetch('https://other.example/api',{}),/fixed destination/);h.db.close();
});
test('fault counters cannot change digest or persist arbitrary response bodies',()=>{
  const h=harness();claimCommissioningFault(h.sql,'a'.repeat(64),'lost-projection-ack');
  assert.throws(()=>claimCommissioningFault(h.sql,'b'.repeat(64),'lost-projection-ack'),/digest conflict/);
  recordLostAcknowledgement(h.sql,'a'.repeat(64),{commentId:'7101',httpStatus:200,at:new Date().toISOString(),secret:'must not persist'});
  assert.equal(h.ledger.readCommissioningFaults()[0].evidence.secret,undefined);h.db.close();
});
