import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initClickUp, executeClickUp, digest, patched, PROJECTS, READ_ONLY_PROJECTS, PANEL, PORTFOLIO } from '../clickup-access.mjs';

function fixture() {
  const db=new DatabaseSync(':memory:');
  const sql={exec(q,...args){const stmt=db.prepare(q);return stmt.columns().length?stmt.all(...args):(stmt.run(...args),[]);}};
  initClickUp(sql);
  const now=1796437200000,env={CLICKUP_READ_TOKEN:'private-read',CLICKUP_PROJECTION_TOKEN:'private-write'};
  const READ_ALL={...PROJECTS,...READ_ONLY_PROJECTS};
  const histories={};let panel='## Current\nOld result\n## Authority and configuration audit\nKEEP USER AUDIT';
  for(const [id,p] of Object.entries(READ_ALL))histories[id]=[{id:p.authority??"staff-fixture",date:'100',comment_text:'AUTHORITY_GRANTED '+p.code+'\nExplicit bounded grant',reply_count:0}];
  const comments=[{id:'1300310000703845',date:'100',comment_text:'HEARTBEAT BM-COORDINATOR-STAGING\n{}',reply_count:0}];
  histories['14ym01uz1g4']=comments;
  const tasks=Object.fromEntries([...Object.keys(READ_ALL),'14ym01uz1g4','14ym01v0mg7','14ym01uz18n','14ym01uz18q','14ym01ukupm'].map(id=>[id,{id,name:id,list:{id:READ_ALL[id]?.home??'unrelated-home'},markdown_description:'## Summary\nOld result\n## Authority and finish line\nKEEP HISTORY',status:{status:'in progress'}}]));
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
      return Response.json({tasks:Object.keys(READ_ALL).filter(id=>!missingMember||id!=='14ym01uz18p').map(id=>tasks[id])});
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
test('targeted report read makes exactly one GET and never claims current project authority',async()=>{
  for(const resource of [{kind:'panel'},{kind:'portfolio'},{kind:'task',task_id:'14ym01uz18p'}]){
    const f=fixture(),r=await f.run({action:'read_report',resource});
    assert.equal(r.read_only,true);assert.equal(r.write_performed,false);assert.equal(r.api_requests,1);
    assert.equal(r.authority_verified,false);assert.equal(r.evidence_scope,'report_content_only');
    assert.equal(r.sha256,await digest(r.text));assert.equal(f.trace[0].method,'GET');
  }
  const f=fixture();for(const input of [{action:'read_report',resource:{kind:'task',task_id:'9258'}},{action:'read_report',resource:{kind:'panel'},scope:'portfolio'}])assert.equal((await f.run(input)).state,'blocked');
  assert.equal(f.trace.length,0);
});
test('evidence reuses the same fresh authority history before POST and independently reads back once',async()=>{
  const f=fixture();const id='14ym01uz18p';
  for(let n=0;n<30;n++)f.histories[id].unshift({id:String(n),date:String(1000+n),comment_text:'Prior evidence',reply_count:0});
  const r=await f.run({action:'evidence',task_id:id,request_id:'efficient_evidence_1',confirmation:confirm,comment_text:'Useful result'});
  assert.equal(r.verified,true);assert.equal(r.api_requests,7);
  assert.equal(f.trace.filter(c=>c.method==='GET'&&new URL(c.url).pathname.endsWith('/comment')).length,4);
  assert.equal(f.trace.filter(c=>c.method==='POST').length,1);assert.equal(f.trace.at(-1).method,'GET');
  const g=fixture();g.missingMember=true;
  assert.equal((await g.run({action:'evidence',task_id:id,request_id:'efficient_evidence_2',confirmation:confirm,comment_text:'Useful result'})).condition,'current_project_authority_unverified');
  assert.ok(g.trace.every(c=>c.method==='GET'));
});
test('portfolio reads complete descriptions, old-page authority and threaded comments with one scoped call',async()=>{
  const f=fixture();for(let n=1;n<=30;n++)f.histories['14ym01uvycx'].unshift({id:String(n),date:String(n+100),comment_text:'Evidence '+n,reply_count:n===1?1:0});
  const r=await f.run({action:'snapshot',scope:'portfolio',include_related:true});
  assert.equal(r.complete,true);assert.equal(r.write_performed,false);assert.equal(r.projects.length,8);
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

for(const [status,body] of [[204,null],[200,''],[200,'OK'],[200,'{broken'],[202,'accepted']]) {
  test(`report accepts ${status}/${JSON.stringify(body)} acknowledgement only after independent GET`,async()=>{
    const f=fixture();
    f.override=(u,i)=>{
      if(i.method!=='PUT')return;
      f.panel=JSON.parse(i.body).content.replaceAll('api_report','api\\_report');
      return new Response(body,{status});
    };
    const plan=await f.run({action:'preview_report',resource:{kind:'panel'},expected_sha256:await digest(f.panel),edits:[{find:'Old result',replace:'api_report succeeded'}]});
    const r=await f.run({action:'apply_report',plan_sha256:plan.plan_sha256,request_id:'ack_shape_test',confirmation:confirm});
    assert.equal(r.verified,true);assert.equal(r.api_requests,3);
    assert.equal(r.readback_equivalence,'literal_inword_underscore_escaping_v1');
    assert.equal(r.sha256,await digest(f.panel));assert.notEqual(r.sha256,r.expected_sha256);
    assert.deepEqual(f.trace.slice(-3).map(c=>c.method),['GET','PUT','GET']);
  });
}
test('successful mutation acknowledgement with wrong persisted content never verifies',async()=>{
  const f=fixture();f.override=(u,i)=>i.method==='PUT'?new Response('OK'):null;
  const plan=await f.run({action:'preview_report',resource:{kind:'panel'},expected_sha256:await digest(f.panel),edits});
  const input={action:'apply_report',plan_sha256:plan.plan_sha256,request_id:'wrong_readback',confirmation:confirm};
  assert.equal((await f.run(input)).condition,'report_readback_unverified');
  assert.equal((await f.run(input)).condition,'uncertain_report_requires_reconciliation');
  assert.equal(f.trace.filter(c=>c.method==='PUT').length,1);
});
test('malformed GET remains blocked and upstream response content stays redacted',async()=>{
  const f=fixture();f.override=()=>new Response('private-read private-write <html>');
  const r=await f.run({action:'snapshot',scope:'heartbeat'});
  assert.equal(r.condition,'api_invalid_json');assert.ok(!JSON.stringify(r).includes('private-'));
});
test('empty comment acknowledgement still requires exact full-history independent readback',async()=>{
  const f=fixture();f.override=(u,i)=>{
    if(i.method!=='POST')return;
    f.histories['14ym01uz18p'].unshift({id:'999998',date:'300',comment_text:JSON.parse(i.body).comment_text,reply_count:0});
    return new Response(null,{status:204});
  };
  const r=await f.run({action:'evidence',task_id:'14ym01uz18p',request_id:'empty_ack_comment',confirmation:confirm,comment_text:'Bounded evidence'});
  assert.equal(r.verified,true);assert.equal(r.comment_id,'999998');assert.equal(f.trace.at(-1).method,'GET');
});
test('lost acknowledgement plus escaped prose reconciles after expiry with one GET and no second PUT',async()=>{
  const f=fixture();f.override=(u,i)=>{
    if(i.method!=='PUT')return;
    f.panel=JSON.parse(i.body).content.replaceAll('api_report','api\\_report');
    throw Error('private-write response lost');
  };
  const plan=await f.run({action:'preview_report',resource:{kind:'panel'},expected_sha256:await digest(f.panel),edits:[{find:'Old result',replace:'api_report'}]});
  const input={action:'apply_report',plan_sha256:plan.plan_sha256,request_id:'escaped_lost_ack',confirmation:confirm};
  assert.equal((await f.run(input)).condition,'write_acknowledgement_unknown');
  f.sql.exec('UPDATE clickup_access_plans SET created=?',f.now-3600001);f.override=null;
  const r=await f.run(input);assert.equal(r.verified,true);assert.equal(r.reconciled,true);assert.equal(r.write_performed,false);assert.equal(r.api_requests,1);
  assert.equal(f.trace.filter(c=>c.method==='PUT').length,1);
  assert.equal((await f.run(input)).reused,true);
});
test('expired unreserved plan and changed raw pre-write hash refuse even equivalent escapes',async()=>{
  const f=fixture();f.panel=f.panel.replace('Old result','old_result');
  const plan=await f.run({action:'preview_report',resource:{kind:'panel'},expected_sha256:await digest(f.panel),edits:[{find:'old_result',replace:'new_result'}]});
  f.panel=f.panel.replace('old_result','old\\_result');
  assert.equal((await f.run({action:'apply_report',plan_sha256:plan.plan_sha256,request_id:'changed_raw_hash',confirmation:confirm})).condition,'report_source_changed');
  f.sql.exec('UPDATE clickup_access_plans SET created=?',f.now-3600001);
  const r=await f.run({action:'apply_report',plan_sha256:plan.plan_sha256,request_id:'expired_new_plan',confirmation:confirm});
  assert.equal(r.condition,'report_plan_expired_or_missing');assert.equal(r.api_requests,0);assert.ok(f.trace.every(c=>c.method==='GET'));
});
test('readback equivalence rejects audit changes and meaningful Markdown/code/link differences',async()=>{
  const cases=[
    ['plain_identifier','changed_identifier'],['plain_identifier','plain\\\\_identifier'],
    ['_emphasis_','\\_emphasis\\_'],['[label](url)','\\[label\\](url)'],
    ['`code_identifier`','`code\\_identifier`'],['    code_identifier','    code\\_identifier'],
    ['```\ncode_identifier\n```','```\ncode\\_identifier\n```'],
    ['~~~\ncode_identifier\n~~~','~~~\ncode\\_identifier\n~~~'],
    ['https://example.test/a_b','https://example.test/a\\_b'],
    ['<a_b>','<a\\_b>'],['plain_identifier','plain_identifier '],
  ];
  for(const [expected,observed] of cases){
    const f=fixture();f.override=(u,i)=>{if(i.method==='PUT'){f.panel=JSON.parse(i.body).content.replace(expected,observed);return new Response(null,{status:204});}};
    const plan=await f.run({action:'preview_report',resource:{kind:'panel'},expected_sha256:await digest(f.panel),edits:[{find:'Old result',replace:expected}]});
    assert.equal((await f.run({action:'apply_report',plan_sha256:plan.plan_sha256,request_id:'meaningful_difference',confirmation:confirm})).condition,'report_readback_unverified',expected);
  }
  const f=fixture();f.panel=f.panel.replace('KEEP USER AUDIT','KEEP_user_AUDIT');
  f.override=(u,i)=>{if(i.method==='PUT'){f.panel=JSON.parse(i.body).content.replace('KEEP_user_AUDIT','KEEP\\_user_AUDIT');return new Response(null,{status:204});}};
  const plan=await f.run({action:'preview_report',resource:{kind:'panel'},expected_sha256:await digest(f.panel),edits});
  assert.equal((await f.run({action:'apply_report',plan_sha256:plan.plan_sha256,request_id:'audit_escape_difference',confirmation:confirm})).condition,'report_readback_unverified');
});
test('entire earlier panel snapshot is protected and legacy reservations keep exact readback',async()=>{
  const f=fixture();f.panel='Old result\n## Earlier control panel snapshot\nOld summary\n## Authority and configuration audit\nAUDIT';
  assert.throws(()=>patched(f.panel,{kind:'panel'},[{find:'Old summary',replace:'remove'}]));
  const plan={resource:{kind:'panel'},before_sha256:await digest(f.panel),after_sha256:await digest(f.panel.replace('Old result','api_report')),edits:[{find:'Old result',replace:'api_report'}]};
  const hash=await digest(JSON.stringify(plan));
  f.sql.exec('INSERT INTO clickup_access_plans VALUES (?,?,?)',hash,JSON.stringify(plan),f.now-3600001);
  f.sql.exec('INSERT INTO clickup_access_writes VALUES (?,?,?,NULL)','legacy_reserved_write',hash,JSON.stringify(plan));
  f.panel=f.panel.replace('Old result','api\\_report');
  const input={action:'apply_report',plan_sha256:hash,request_id:'legacy_reserved_write',confirmation:confirm};
  assert.equal((await f.run(input)).condition,'uncertain_report_requires_reconciliation');
  f.panel=f.panel.replace('api\\_report','api_report');assert.equal((await f.run(input)).verified,true);
  assert.ok(f.trace.every(c=>c.method==='GET'));
});

test('eight original coverage is narrow read-only; all five pinned receipts including Staff may be after header',async()=>{
  const f=fixture(), ids=Object.keys(READ_ONLY_PROJECTS);
  f.histories['14ym01v2a7x'][0].comment_text='Read-only baseline started.\n\nAUTHORITY_GRANTED STAFFOPS-04 — 13 December 2026, Sydney\nBounded owner mandate';
  f.histories['14ym01uedtu'][0].comment_text='NEXT ACTION — Work: check\n\nAUTHORITY_GRANTED CURTAINS-07\nExact bounded grant';
  f.tasks['14ym01uedtu'].markdown_description='Original text\n\\[truncated\\]';
  f.tasks['14ym01uedtu'].custom_fields=[{id:'967a443c-8816-41ce-8656-7e31f6886c8b',value:'https://chatgpt.com/c/fixture'},{id:'not-allowed',value:'secret-fixture'}];
  const r=await f.run({action:'snapshot',scope:'portfolio'});
  assert.equal(r.complete,true); assert.equal(r.projects.length,8); assert.equal(r.coverage.all_active_registry_covered,true);
  for(const id of ids) {
    const p=r.projects.find(x=>x.task_id===id);assert.ok(p);assert.equal(p.authority.report_write_allowlisted,false);
    assert.equal(p.authority.admitted,true);assert.equal(p.task.home_list_id,READ_ONLY_PROJECTS[id].home);
  }
  const staff=r.projects.find(x=>x.task_id==='14ym01v2a7x');assert.equal(staff.authority.present,true);assert.equal(staff.authority.comment_id,'1300310000815229');
  const curtains=r.projects.find(x=>x.task_id==='14ym01uedtu');assert.equal(curtains.task.description_truncated_marker,true);
  assert.equal(curtains.task.working_chat.value,'https://chatgpt.com/c/fixture');
  assert.ok(!JSON.stringify(r).includes('secret-fixture'));
  assert.ok(f.trace.every(t=>t.method==='GET'));
  for(const id of ids) {
    const g=fixture();const t=await g.run({action:'task',task_id:id});assert.equal(t.complete,true);
    const before=g.trace.length;
    const w=await g.run({action:'evidence',task_id:id,request_id:'blocked_test_1',confirmation:confirm,comment_text:'must not write'});
    assert.equal(w.condition,'report_task_not_allowlisted');
    const p=await g.run({action:'preview_report',resource:{kind:'task',task_id:id},expected_sha256:'0'.repeat(64),edits});
    assert.equal(p.condition,'report_task_not_allowlisted');assert.equal(g.trace.length,before);
  }
});
test('unknown active entry is never fetched and prevents claiming complete coverage',async()=>{
  const f=fixture();
  f.override=(u,i)=>u.pathname==='/api/v2/list/'+PORTFOLIO+'/task'?Response.json({tasks:[...Object.keys({...PROJECTS,...READ_ONLY_PROJECTS}).map(id=>f.tasks[id]),{id:'unapproved9',status:{status:'in progress'}}]}):null;
  const r=await f.run({action:'snapshot',scope:'portfolio'});
  assert.equal(r.complete,false);assert.deepEqual(r.coverage.uncovered_active_registry_ids,['unapproved9']);
  assert.ok(!f.trace.some(t=>t.url.includes('unapproved9')));
  const p=await f.run({action:'task',task_id:'unapproved9'});assert.equal(p.condition,'task_not_allowlisted');
});
test('receipt removal, wrong marker and threaded revocation cannot admit',async()=>{
  const f=fixture(),id='14ym01urjt9';
  f.histories[id][0].comment_text='AUTHORITY_GRANTED FACTORY-080 invalid suffix';
  let r=await f.run({action:'snapshot',scope:'portfolio'});
  assert.equal(r.projects.find(x=>x.task_id===id).authority.admitted,false);
  const g=fixture();g.histories[id][0].comment_text='NEXT ACTION\nAUTHORITY_GRANTED FACTORY-08';
  g.histories[id].unshift({id:'1',date:'200',comment_text:'Owner response',reply_count:1});
  g.override=(u,i)=>u.pathname==='/api/v2/comment/1/reply'?Response.json({comments:[{id:'7',date:'201',comment_text:'AUTHORITY_REVOKED FACTORY-08',reply_count:0}]}):null;
  r=await g.run({action:'snapshot',scope:'portfolio'});assert.equal(r.projects.find(x=>x.task_id===id).authority.admitted,false);
  assert.equal(r.projects.find(x=>x.task_id===id).authority.explicit_revocation_marker,true);
  const h=fixture();h.tasks[id].list.id='wrong-home';assert.equal((await h.run({action:'task',task_id:id})).condition,'original_home_mismatch');
});
test('current-sized full history model fits unchanged 60 request cap, no skipped replies',async()=>{
 const f=fixture(), counts={'14ym01uvycx':39,'14ym01ujz0n':80,'14ym01uz18p':53,'14ym01v2a7x':161,'14ym01ure5x':9,'14ym01ukufq':17,'14ym01uedtu':55,'14ym01urjt9':24};
 const threadSizes=new Map();let n=0;
 for(const [id,count] of Object.entries(counts)) {
   for(let j=1;j<count;j++) f.histories[id].unshift({id:String(8000000+(++n)),date:String(100+n),comment_text:'Fixture history '+j,reply_count:0});
 }
 for(const [id,groups] of Object.entries({'14ym01uvycx':[1],'14ym01uedtu':[1,1,1],'14ym01v2a7x':[1,1,1,1,2,1,5,1,1,1,2,4,1,1,1,1]})) {
   groups.forEach((size,j)=>{const c=f.histories[id][j];c.reply_count=size;threadSizes.set(c.id,size);});
 }
 f.override=(u,i)=>{const m=/^\/api\/v2\/comment\/([^/]+)\/reply$/.exec(u.pathname);if(!m)return null;
  return Response.json({comments:Array.from({length:threadSizes.get(m[1])},(_,j)=>({id:m[1]+'-'+j,date:String(500+j),comment_text:'Fixture threaded evidence',reply_count:0}))});
 };
 const r=await f.run({action:'snapshot',scope:'portfolio'});assert.equal(r.complete,true);
 assert.equal(r.projects.length,8);assert.equal(r.projects.reduce((n,p)=>n+p.comments.length,0),438);
 assert.equal(r.projects.reduce((n,p)=>n+Object.values(p.replies).flat().length,0),29);
 assert.ok(r.api_requests<=60);assert.ok(f.trace.every(x=>x.method==='GET'));
 console.log('CURRENT-SIZED MODEL REQUESTS='+r.api_requests);
});

test('Staff authority requires the exact historical receipt and is denied on revocation/closure',async()=>{
 const id='14ym01v2a7x', f=fixture();
 f.histories[id][0].id='counterfeit-receipt';
 const a=await f.run({action:'snapshot',scope:'portfolio'});assert.equal(a.projects.find(x=>x.task_id===id).authority.admitted,false);
 const g=fixture();g.histories[id][0].comment_text='Read-only baseline\n\nAUTHORITY_GRANTED STAFFOPS-04 — 13 December 2026, Sydney';
 g.histories[id].unshift({id:'1',date:'200',comment_text:'Owner response',reply_count:1});
 g.override=(u,i)=>u.pathname==='/api/v2/comment/1/reply'?Response.json({comments:[{id:'7',date:'201',comment_text:'AUTHORITY_PAUSED STAFFOPS-04',reply_count:0}]}):null;
 const b=await g.run({action:'snapshot',scope:'portfolio'});assert.equal(b.projects.find(x=>x.task_id===id).authority.admitted,false);
 assert.equal(b.projects.find(x=>x.task_id===id).authority.explicit_revocation_marker,true);
 const h=fixture();h.tasks[id].status={status:'closed'};
 const c=await h.run({action:'snapshot',scope:'portfolio'});assert.equal(c.projects.find(x=>x.task_id===id).authority.admitted,false);
});
