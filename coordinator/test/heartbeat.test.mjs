import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { heartbeatMarker,heartbeatDue,parseHeartbeat,assessHeartbeat,initHeartbeat,readHeartbeat,claimHeartbeat,pinHeartbeatComment,stageHeartbeat,verifyHeartbeat,publishHeartbeat,canonicalHeartbeatTick,heartbeatFailureCode } from '../heartbeat.mjs';
const tick=Date.parse('2026-11-30T09:00:00Z');
test('platform Cron timestamps with seconds map to one canonical minute without changing cadence',()=>{
  assert.equal(canonicalHeartbeatTick(tick+27000,tick+28000),tick);
  assert.equal(canonicalHeartbeatTick(tick+59999,tick+60000),tick);
  assert.equal(heartbeatDue(canonicalHeartbeatTick(tick+27000,tick+28000),{HEARTBEAT_ENABLED:'true'},tick+28000),true);
  assert.equal(heartbeatDue(canonicalHeartbeatTick(tick+87000,tick+88000),{HEARTBEAT_ENABLED:'true'},tick+88000),false);
  for(const bad of [NaN,'1796030967000',0,-1,tick+90000])assert.throws(()=>canonicalHeartbeatTick(bad,tick+28000),/Invalid heartbeat/);
});
test('health failure logs classify fixed errors without copying arbitrary exception text',()=>{
  assert.equal(heartbeatFailureCode(Error('Invalid heartbeat tick')),'invalid_scheduled_time');
  assert.equal(heartbeatFailureCode(Error('Heartbeat creation acknowledgement unconfirmed')),'creation_unconfirmed');
  assert.equal(heartbeatFailureCode(Error('private upstream response')),'unclassified_heartbeat_failure');
});
function harness(mode='normal'){
  const db=new DatabaseSync(':memory:');const sql={exec(q,...a){const s=db.prepare(q);return s.columns().length?s.all(...a):(s.run(...a),[]);}};initHeartbeat(sql);
  const ledger={readHeartbeat:()=>readHeartbeat(sql),claimHeartbeat:(...a)=>claimHeartbeat(sql,...a),pinHeartbeatComment:(...a)=>pinHeartbeatComment(sql,...a),stageHeartbeat:(...a)=>stageHeartbeat(sql,...a),verifyHeartbeat:(...a)=>verifyHeartbeat(sql,...a)};
  const comments=[];let posts=0,puts=0,sourceReads=0;
  const env={HEARTBEAT_ENABLED:'true',RECEIPT_RECOVERY_POLICY:'operator-event',ALLOWED_CLICKUP_TASK_IDS:'14ym01uz1hf',ALERT_CLICKUP_TASK_ID:'14ym01uz1g4',CLICKUP_ALERT_TOKEN:'fixture-alert',CLICKUP_READ_TOKEN:'fixture-read',CLICKUP_PROJECTION_TOKEN:'fixture-project'};
  const fetcher=async(url,options)=>{
    assert.equal(options.redirect,'manual');assert.equal(new URL(url).origin,'https://api.clickup.com');
    if(url.includes('/task/14ym01uz1hf/')){sourceReads++;return mode==='source-403'?new Response(null,{status:403}):Response.json({comments:[]});}
    if(options.method==='POST'){posts++;const c={id:'9101',date:String(tick),comment_text:JSON.parse(options.body).comment_text};if(mode!=='lost-invisible')comments.push(c);if(mode==='lost-create'||mode==='lost-invisible')throw Error('lost acknowledgement');return Response.json({id:c.id});}
    if(options.method==='PUT'){puts++;assert.equal(url,'https://api.clickup.com/api/v2/comment/9101');comments[0].comment_text=JSON.parse(options.body).comment_text;if(mode==='lost-update')throw Error('lost acknowledgement');return Response.json({});}
    return Response.json({comments});
  };
  return {db,sql,ledger,env,fetcher,comments,get posts(){return posts;},get puts(){return puts;},get sourceReads(){return sourceReads;}};
}
test('heartbeat creates once, updates the same record, and ignores repeated or older ticks',async()=>{
  const h=harness();const a=await publishHeartbeat(tick,h.env,h.ledger,h.fetcher,tick+1000);assert.equal(a.state,'verified_in_clickup');
  assert.equal((await publishHeartbeat(tick,h.env,h.ledger,h.fetcher,tick+2000)).state,'already_verified');
  await publishHeartbeat(tick+900000,h.env,h.ledger,h.fetcher,tick+901000);
  assert.equal((await publishHeartbeat(tick,h.env,h.ledger,h.fetcher,tick+902000)).state,'not_due');
  assert.equal(h.posts,1);assert.equal(h.puts,1);assert.equal(h.sourceReads,2);assert.equal(h.comments.length,1);assert.equal(assessHeartbeat(h.comments,tick+902000).state,'healthy');h.db.close();
});
test('lost accepted creation is reconciled through its original reservation',async()=>{
  const h=harness('lost-create');await assert.rejects(()=>publishHeartbeat(tick,h.env,h.ledger,h.fetcher,tick+1000),/lost acknowledgement/);
  const result=await publishHeartbeat(tick,h.env,h.ledger,h.fetcher,tick+2000);assert.equal(result.commentId,'9101');assert.equal(h.posts,1);assert.equal(h.puts,0);h.db.close();
});
test('an invisible uncertain creation never allows another POST',async()=>{
  const h=harness('lost-invisible');await assert.rejects(()=>publishHeartbeat(tick,h.env,h.ledger,h.fetcher,tick+1000),/lost acknowledgement/);
  await assert.rejects(()=>publishHeartbeat(tick+900000,h.env,h.ledger,h.fetcher,tick+901000),/reconcile/);assert.equal(h.posts,1);h.db.close();
});
test('lost update acknowledgement reuses the pending body and reads it back',async()=>{
  const h=harness('lost-update');await publishHeartbeat(tick,h.env,h.ledger,h.fetcher,tick+1000);
  await assert.rejects(()=>publishHeartbeat(tick+900000,h.env,h.ledger,h.fetcher,tick+901000),/lost acknowledgement/);
  const result=await publishHeartbeat(tick+900000,h.env,h.ledger,h.fetcher,tick+902000);assert.equal(result.state,'verified_in_clickup');assert.equal(h.puts,1);assert.equal(h.posts,1);h.db.close();
});
test('dependency and policy failures publish degraded evidence, never healthy claims',async()=>{
  const h=harness('source-403');const result=await publishHeartbeat(tick,h.env,h.ledger,h.fetcher,tick+1000);assert.equal(result.report.condition,'source_http_403');assert.equal(assessHeartbeat(h.comments,tick+2000).state,'degraded');h.db.close();
  const other=harness();delete other.env.RECEIPT_RECOVERY_POLICY;const b=await publishHeartbeat(tick,other.env,other.ledger,other.fetcher,tick+1000);assert.equal(b.report.condition,'policy_not_configured');assert.equal(other.sourceReads,0);other.db.close();
});
test('observer distinguishes stale, missing, duplicate, malformed and future records',async()=>{
  const h=harness();await publishHeartbeat(tick,h.env,h.ledger,h.fetcher,tick+1000);
  assert.equal(assessHeartbeat([],tick).state,'missing');assert.equal(assessHeartbeat([...h.comments,...h.comments],tick).state,'conflict');
  assert.equal(assessHeartbeat(h.comments,tick+46*60000).state,'stale');assert.equal(assessHeartbeat(h.comments,tick-10*60000).state,'clock_conflict');
  assert.equal(assessHeartbeat([{id:'x',comment_text:heartbeatMarker+'\n{}'}],tick).state,'invalid');h.db.close();
});
test('cron enablement, quarter-hour cadence and temporary minute window are bounded',()=>{
  assert.equal(heartbeatDue(tick,{},tick),false);assert.equal(heartbeatDue(tick,{HEARTBEAT_ENABLED:'true'},tick),true);
  assert.equal(heartbeatDue(tick+60000,{HEARTBEAT_ENABLED:'true'},tick+61000),false);
  assert.equal(heartbeatDue(tick+60000,{HEARTBEAT_ENABLED:'true',HEARTBEAT_COMMISSIONING_UNTIL:new Date(tick+120000).toISOString()},tick+61000),true);
  assert.equal(heartbeatDue(tick+60000,{HEARTBEAT_ENABLED:'true',HEARTBEAT_COMMISSIONING_UNTIL:new Date(tick+3600000).toISOString()},tick+61000),false);
});
test('heartbeat cannot create on another target or rebind an existing comment',async()=>{
  const h=harness();await assert.rejects(()=>publishHeartbeat(tick,{...h.env,ALERT_CLICKUP_TASK_ID:'other'},h.ledger,h.fetcher,tick),/fixed heartbeat/);assert.equal(h.posts,0);
  await publishHeartbeat(tick,h.env,h.ledger,h.fetcher,tick+1000);assert.throws(()=>h.ledger.pinHeartbeatComment('9999'),/identity conflict/);h.db.close();
});
test('unregistered existing markers and arbitrary extra fields are rejected',async()=>{
  const h=harness();await publishHeartbeat(tick,h.env,h.ledger,h.fetcher,tick+1000);const body=h.comments[0].comment_text;const report=parseHeartbeat(body);
  assert.throws(()=>parseHeartbeat(heartbeatMarker+'\n'+JSON.stringify({...report,private:'never stored'})),/Invalid/);
  const next=harness();next.comments.push({...h.comments[0]});await assert.rejects(()=>publishHeartbeat(tick,next.env,next.ledger,next.fetcher,tick+1000),/Unregistered/);assert.equal(next.posts,0);h.db.close();next.db.close();
});
