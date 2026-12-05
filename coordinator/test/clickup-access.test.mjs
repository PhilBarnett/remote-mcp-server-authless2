import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initClickUp, executeClickUp, digest, patched, PROJECTS, PANEL, PORTFOLIO } from '../clickup-access.mjs';

function fixture() {
  const db=new DatabaseSync(':memory:');
  const sql={exec(q,...args){const stmt=db.prepare(q);return stmt.columns().length?stmt.all(...args):(stmt.run(...args),[]);}};
  initClickUp(sql);
  const now=1796437200000,env={CLICKUP_READ_TOKEN:'private-read',CLICKUP_PROJECTION_TOKEN:'private-write'};
  const histories={};let panel='## Current\nOld result\n## Authority and configuration audit\nKEEP USER AUDIT';
  for(const [id,p] of Object.entries(PROJECTS))histories[id]=[{id:p.authority,date:'100',comment_text:'AUTHORITY_GRANTED '+p.code+'\nExplicit bounded grant',reply_count:0}];
  const comments=[{id:'1300310000703845',date:'100',comment_text:'HEARTBEAT BM-COORDINATOR-STAGING\n{}',reply_count:0}];
  histories['14ym01uz1g4']=comments;
  const tasks=Object.fromEntries([...Object.keys(PROJECTS),'14ym01uz1g4','14ym01v0mg7','14ym01uz18n','14ym01uz18q','14ym01ukupm'].map(id=>[id,{id,name:id,list:{id:PROJECTS[id]?.home??'unrelated-home'},markdown_description:'## Summary\nOld result\n## Authority and finish line\nKEEP HISTORY',status:{status:'in progress'}}]));
  const trace=[]; let mutationFailure=null,override=null,missingMember=false;
  async function fetcher(url,init){
    const u=new URL(url);trace.push({url,method:init.method,body:init.body});
    assert.equal(u.origin,'https://api.clickup.com');assert.equal(init.redirect,'manual');
    assert.equal(init.headers.Authorization,init.method==='GET'?env.CLICKUP_READ_TOKEN:env.CLICKUP_PROJECTION_TOKEN);
    if(override){const r=override(u,init);if(r)return r;}
    const taskPath=/^\/api\/v2\/task\/([^/]+)$/.exec(u.pathname);
    if(taskPath){const id=taskPath[1];if(init.method==='PUT'){tasks[id].markdown_description=JSON.parse(init.body).markdown_description;if(mutationFailure)throw Error('private secret error');}return Response.json(tasks[id]);}
    if(u.pathname===PANEL){if(init.method==='PUT'){panel=JSON.parse(init.body).content;if(mutationFailure)throw Error('private secret error');}return Response.json({id:'8cq1kxu-436',content:panel});}
    if(u.pathname==='/api/v2/list/'+PORTFOLIO)return Response.json({id:PORTFOLIO,content:'Current\nOld result\nPREVIOUS CHECKS / AUDIT — retained:\nKEEP HISTORY'});
    if(u.pathname==='/api/v2/list/'+PORTFOLIO+'/task'){
      assert.equal(u.searchParams.get('include_timl'),'true');assert.equal(u.searchParams.get('include_closed'),'true');
      return Response.json({tasks:Object.keys(PROJECTS).filter(id=>!missingMember||id!=='14ym01uz18p').map(id=>tasks[id])});
    }
    const cp=/^\/api\/v2\/task\/([^/]+)\/comment$/.exec(u.pathname);
    if(cp){const id=cp[1];histories[id]??=[];if(init.method==='POST'){
      assert.equal(JSON.parse(init.body).notify_all,false);histories[id].unshift({id:'999999',date:'200',comment_text:JSON.parse(init.body).comment_text,reply_count:0});
      if(mutationFailure)throw Error('private secret error');return Response.json({id:'999999'});
    }
    const at=u.searchParams.has('start_id')?histories[id].findIndex(c=>c.id===u.searchParams.get('start_id'))+1:0;
    return Response.json({comments:histories[id].slice(at,at+25)});}
    if(u.pathname==='/api/v2/comment/1/reply')return Response.json({comments:[{id:'reply1',date:'100',comment_text:'Full threaded evidence',reply_count:0}]});
    assert.fail('Unexpected API route '+u.pathname);
  }
  const run=input=>executeClickUp(input,env,sql,fetcher,()=>now);
  return {run,db,sql,env,trace,tasks,histories,now,get panel(){return panel;},set panel(x){panel=x;},set failure(x){mutationFailure=x;},set override(x){override=x;},set missingMember(x){missingMember=x;}};
}
const edits=[{find:'Old result',replace:'Verified useful result'}];
const confirm='CONFIRM CLICKUP COORDINATOR REPORT';
test('portfolio reads complete descriptions, old-page authority and threaded comments with one scoped call',async()=>{
  const f=fixture();for(let n=1;n<=30;n++)f.histories['14ym01uvycx'].unshift({id:String(n),date:String(n+100),comment_text:'Evidence '+n,reply_count:n===1?1:0});
  const r=await f.run({action:'snapshot',scope:'portfolio',include_related:true});
  assert.equal(r.complete,true);assert.equal(r.write_performed,false);assert.equal(r.projects.length,3);
  const meta=r.projects.find(p=>p.task.id==='14ym01uvycx');assert.equal(meta.comments.length,31);assert.equal(meta.replies['1'][0].comment_text,'Full threaded evidence');assert.equal(meta.authority.admitted,true);
  assert.equal(r.related.length,4);assert.ok(f.trace.every(c=>c.method==='GET'));
});
test('heartbeat snapshot is limited to task and complete comments without project or list traffic',async()=>{
  const f=fixture();const r=await f.run({action:'snapshot',scope:'heartbeat'});assert.equal(r.complete,true);assert.equal(f.trace.length,2);assert.equal(r.heartbeat.comments[0].id,'1300310000703845');
});
test('unrelated targets and malformed action fields make zero requests',async()=>{
  const f=fixture();for(const input of [{action:'task',task_id:'9258'},{action:'task',task_id:'14ym01uz18p',url:'https://evil.test'},{action:'evidence',task_id:'14ym01uz1g4',request_id:'unsafe_write',confirmation:confirm,comment_text:'NO'}])assert.equal((await f.run(input)).state,'blocked');
  assert.equal(f.trace.length,0);
});
test('missing read credential and upstream error bodies never expose credentials',async()=>{
  const f=fixture();delete f.env.CLICKUP_READ_TOKEN;assert.equal((await f.run({action:'snapshot',scope:'heartbeat'})).condition,'read_credential_unavailable');assert.equal(f.trace.length,0);
  f.env.CLICKUP_READ_TOKEN='private-read';f.override=()=>new Response('private-write private-read',{status:403});const r=await f.run({action:'snapshot',scope:'heartbeat'});assert.equal(r.condition,'api_http_403');assert.ok(!JSON.stringify(r).includes('private-'));
});
test('missing registry member or moved original never becomes admitted',async()=>{
  const f=fixture();f.missingMember=true;let r=await f.run({action:'snapshot',scope:'portfolio'});assert.equal(r.projects.find(p=>p.task.id==='14ym01uz18p').authority.admitted,false);
  f.tasks['14ym01uz18p'].list.id='wrong-home';r=await f.run({action:'task',task_id:'14ym01uz18p'});assert.equal(r.condition,'original_home_mismatch');
});
test('missing reply count and stalled pagination are incomplete, never empty history',async()=>{
  const f=fixture();delete f.histories['14ym01uz1g4'][0].reply_count;assert.equal((await f.run({action:'snapshot',scope:'heartbeat'})).condition,'reply_count_unverified');
  const g=fixture();g.override=()=>Response.json({id:'14ym01uz1g4',name:'hb',list:{id:'x'},description:'ok',comments:Array.from({length:25},()=>({id:'1',date:'1',comment_text:'x',reply_count:0}))});
  assert.equal((await g.run({action:'snapshot',scope:'heartbeat'})).condition,'comment_pagination_conflict');
});
test('patches preserve the audit tail and reject missing, duplicated or historical fragments',()=>{
  const before='## Current\nOld result\n## Authority and configuration audit\nKEEP USER AUDIT';
  assert.equal(patched(before,{kind:'panel'},edits),'## Current\nVerified useful result\n## Authority and configuration audit\nKEEP USER AUDIT');
  for(const bad of [[{find:'KEEP USER AUDIT',replace:'removed'}],[{find:'missing',replace:'x'}]])assert.throws(()=>patched(before,{kind:'panel'},bad));
  assert.throws(()=>patched(before.replace('Old result','Old result Old result'),{kind:'panel'},edits));
});
test('preview is read-only and changed source refuses apply before PUT',async()=>{
  const f=fixture();const plan=await f.run({action:'preview_report',resource:{kind:'panel'},expected_sha256:await digest(f.panel),edits});assert.equal(plan.state,'preview');assert.ok(f.trace.every(c=>c.method==='GET'));
  f.panel=f.panel.replace('Old result','Phil edited this');const r=await f.run({action:'apply_report',plan_sha256:plan.plan_sha256,request_id:'panel_result_1',confirmation:confirm});assert.equal(r.condition,'report_source_changed');assert.ok(f.trace.every(c=>c.method==='GET'));
});
test('a lost PUT acknowledgement reconciles by GET and never repeats the mutation',async()=>{
  const f=fixture();const plan=await f.run({action:'preview_report',resource:{kind:'panel'},expected_sha256:await digest(f.panel),edits});
  const input={action:'apply_report',plan_sha256:plan.plan_sha256,request_id:'panel_result_2',confirmation:confirm};f.failure=true;assert.equal((await f.run(input)).state,'blocked');f.failure=false;
  const r=await f.run(input);assert.equal(r.verified,true);assert.ok(f.panel.endsWith('KEEP USER AUDIT'));assert.equal(f.trace.filter(c=>c.method==='PUT').length,1);
  assert.equal((await f.run(input)).reused,true);assert.equal(f.trace.filter(c=>c.method==='PUT').length,1);
});
test('lost comment acknowledgement reconciles the exact marker and body once',async()=>{
  const f=fixture();const input={action:'evidence',task_id:'14ym01uz18p',request_id:'premium_evidence_1',confirmation:confirm,comment_text:'Bounded actual-source result'};
  f.failure=true;assert.equal((await f.run(input)).state,'blocked');f.failure=false;const r=await f.run(input);assert.equal(r.verified,true);assert.equal(r.comment_id,'999999');assert.equal(f.trace.filter(c=>c.method==='POST').length,1);
  assert.equal((await f.run({...input,comment_text:'different'})).condition,'request_id_conflict');
});
test('unconfirmed comment with no readback is not retried',async()=>{
  const f=fixture();f.override=(u,i)=>i.method==='POST'?new Response(null,{status:503}):null;
  const input={action:'evidence',task_id:'14ym01uz18p',request_id:'premium_evidence_2',confirmation:confirm,comment_text:'A result'};
  assert.equal((await f.run(input)).condition,'api_http_503');assert.equal((await f.run(input)).condition,'uncertain_comment_requires_reconciliation');assert.equal(f.trace.filter(c=>c.method==='POST').length,1);
});
test('429 cooldown is durable and suppresses further HTTP requests',async()=>{
  const f=fixture();f.override=()=>new Response(null,{status:429,headers:{'Retry-After':'120'}});
  assert.equal((await f.run({action:'snapshot',scope:'heartbeat'})).retry_after_seconds,120);assert.equal((await f.run({action:'snapshot',scope:'heartbeat'})).condition,'api_rate_limited');assert.equal(f.trace.length,1);
});
test('redirects are refused and there is no automatic upstream retry',async()=>{
  const f=fixture();f.override=()=>new Response(null,{status:302,headers:{Location:'https://evil.test/token'}});assert.equal((await f.run({action:'snapshot',scope:'heartbeat'})).condition,'api_http_302');assert.equal(f.trace.length,1);
});
