import assert from 'node:assert/strict';
import * as runtime from 'miniflare';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { build } from 'esbuild';
const root=fileURLToPath(new URL('../coordinator/',import.meta.url));
const trace=[];
let panel='## Current\nOld result\n## Authority and configuration audit\nKEEP AUDIT';
let acknowledgementStatus=204;
const bundled=await build({entryPoints:[join(root,'cloudflare.mjs')],bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:*','node:*']});
const options={workers:[{
  name:'access-client',modules:true,script:`export default {async fetch(request,env){return Response.json(await env.CLICKUP_ACCESS.execute(await request.json()));}}`,
  compatibilityDate:'2026-07-02',serviceBindings:{CLICKUP_ACCESS:{name:'blindmotion-coordinator-staging',entrypoint:'CoordinatorClickUpAccess'}},
},{name:'blindmotion-coordinator-staging',modules:true,script:bundled.outputFiles[0].text,
  compatibilityDate:'2026-07-02',durableObjects:{VERDICTS:{className:'VerdictLedger',useSQLite:true}},
  bindings:{CLICKUP_READ_TOKEN:'private-api-read',CLICKUP_PROJECTION_TOKEN:'private-api-write'},
  outboundService:async request=>{
    const url=new URL(request.url);trace.push({method:request.method,path:url.pathname});
    assert.equal(url.origin,'https://api.clickup.com');assert.equal(request.headers.get('Authorization'),request.method==='GET'?'private-api-read':'private-api-write');
    if(url.pathname==='/api/v3/workspaces/9016758202/docs/8cq1kxu-1696/pages/8cq1kxu-436'){
      if(request.method==='PUT'){
        panel=(await request.json()).content.replaceAll('api_report','api\\_report');
        return new Response(null,{status:acknowledgementStatus});
      }
      assert.equal(request.method,'GET');return Response.json({id:'8cq1kxu-436',content:panel});
    }
    assert.equal(request.method,'GET');
    if(url.pathname==='/api/v2/task/14ym01v2a7x')return Response.json({id:'14ym01v2a7x',name:'Staff',list:{id:'1300310000015173'},description:'Original Staff task',custom_fields:[{id:'967a443c-8816-41ce-8656-7e31f6886c8b',value:'https://chatgpt.com/c/test-fixture'}]});
    if(url.pathname==='/api/v2/task/14ym01v2a7x/comment')return Response.json({comments:[{id:'1300310000815229',date:'100',reply_count:0,comment_text:'Read-only baseline\nAUTHORITY_GRANTED STAFFOPS-04 — 13 December 2026, Sydney'}]});
    if(url.pathname==='/api/v2/task/14ym01uz1g4')return Response.json({id:'14ym01uz1g4',name:'Stage5',list:{id:'source-home'},description:'Original task'});
    assert.equal(url.pathname,'/api/v2/task/14ym01uz1g4/comment');
    return Response.json({comments:[{id:'1300310000703845',date:'100',reply_count:0,comment_text:'HEARTBEAT BM-COORDINATOR-STAGING\n{}'}]});
  },
}]};
const mf=new runtime.Miniflare(runtime.convertV4MiniflareOptions?runtime.convertV4MiniflareOptions(options):options);
try {
  const client=await mf.getWorker('access-client'),target=await mf.getWorker('blindmotion-coordinator-staging');
  assert.equal((await target.fetch('https://private.invalid/')).status,404);
  const call=input=>client.fetch('https://client.invalid/',{method:'POST',body:JSON.stringify(input)}).then(r=>r.json());
  const results=await Promise.all([call({action:'snapshot',scope:'heartbeat'}),call({action:'snapshot',scope:'heartbeat'})]);
  for(const r of results){assert.equal(r.complete,true);assert.equal(r.source,'clickup_standard_api');assert.equal(r.api_requests,2);assert.equal(r.heartbeat.comments[0].id,'1300310000703845');assert.ok(!JSON.stringify(r).includes('private-api-'));}
  assert.equal((await call({action:'task',task_id:'9258'})).condition,'task_not_allowlisted');
  assert.equal(trace.length,4);
  const targeted=await call({action:'read_report',resource:{kind:'panel'}});
  assert.equal(targeted.text,panel);assert.equal(targeted.api_requests,1);assert.equal(targeted.authority_verified,false);
  const sha=async text=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(b=>b.toString(16).padStart(2,'0')).join('');
  const preview=await call({action:'preview_report',resource:{kind:'panel'},expected_sha256:await sha(panel),edits:[{find:'Old result',replace:'api_report verified'}]});
  const first=await call({action:'apply_report',plan_sha256:preview.plan_sha256,request_id:'runtime_empty_ack',confirmation:'CONFIRM CLICKUP COORDINATOR REPORT'});
  assert.equal(first.verified,true);assert.equal(first.readback_equivalence,'literal_inword_underscore_escaping_v1');assert.equal(first.api_requests,3);
  assert.ok(panel.endsWith('KEEP AUDIT'));
  const second=await call({action:'preview_report',resource:{kind:'panel'},expected_sha256:await sha(panel),edits:[{find:'verified',replace:'reconciled'}]});
  const input={action:'apply_report',plan_sha256:second.plan_sha256,request_id:'runtime_uncertain_ack',confirmation:'CONFIRM CLICKUP COORDINATOR REPORT'};
  acknowledgementStatus=503;assert.equal((await call(input)).condition,'api_http_503');
  const reconciled=await call(input);assert.equal(reconciled.verified,true);assert.equal(reconciled.write_performed,false);assert.equal(reconciled.api_requests,1);
  assert.equal((await call(input)).reused,true);assert.equal(trace.filter(t=>t.method==='PUT').length,2);
  const beforeStaff=trace.length;
  const staff=await call({action:'task',task_id:'14ym01v2a7x'});
  assert.equal(staff.complete,true);assert.equal(staff.api_requests,2);
  assert.equal(staff.task.home_list_id,'1300310000015173');
  assert.equal(staff.task.working_chat.value,'https://chatgpt.com/c/test-fixture');
  assert.equal(staff.comments[0].id,'1300310000815229');
  assert.equal((await call({action:'evidence',task_id:'14ym01v2a7x',request_id:'deny-staff-write',comment_text:'must not write',confirmation:'CONFIRM CLICKUP COORDINATOR REPORT'})).condition,'report_task_not_allowlisted');
  assert.equal(trace.length,beforeStaff+2);
  panel+='\n[truncated]';
  const incomplete=await call({action:'read_report',resource:{kind:'panel'}});
  assert.equal(incomplete.content_truncated_marker,true);
  const refused=await call({action:'preview_report',resource:{kind:'panel'},expected_sha256:incomplete.sha256,edits:[{find:'reconciled',replace:'must not replace'}]});
  assert.equal(refused.condition,'report_source_truncated');
  assert.equal(trace.filter(t=>t.method==='PUT').length,2);
  console.log('PASS: fixed Staff task read through native transport; writes denied');
  console.log('PASS: private Worker RPC → Durable Object SQLite; scoped reads; empty-ack/escaped reporting independently verified; reserved write reconciled without replay; public fetch404; unrelated target denied.');
} finally {await mf.dispose();}

// A fresh native runtime exercises the unchanged public snapshot tool through three
// distinct private RPC calls. Synthetic fixture matches current 27 Dec CQL counts; no real ClickUp writes.
const {PROJECTS,READ_ONLY_PROJECTS,PORTFOLIO,PANEL}=await import('../coordinator/clickup-access.mjs');
const all={...PROJECTS,...READ_ONLY_PROJECTS};
const counts={'14ym01uvycx':39,'14ym01ujz0n':84,'14ym01uz18p':56,'14ym01v2a7x':221,'14ym01ure5x':14,'14ym01ukufq':40,'14ym01uedtu':69,'14ym01urjt9':35};
const tasks=Object.entries(all).map(([id,p])=>({id,name:'Synthetic '+p.code,list:{id:p.home},description:'Synthetic original '+p.code,status:{status:'in progress'}}));
const history=new Map(),replyMap=new Map(),portfolioTrace=[];
const heartbeatHistory=Array.from({length:28},(_,j)=>({id:String(7000000+j),date:String(101+j),reply_count:0,comment_text:'Synthetic Stage5 history'}));
heartbeatHistory.push({id:'1300310000703845',date:'100',reply_count:0,comment_text:'HEARTBEAT BM-COORDINATOR-STAGING\n{}'});
let fixturePanel='## Current\nSynthetic panel\n## Authority and configuration audit\nKEEP AUDIT';
let serial=0;
for(const [id,p] of Object.entries(all)){
  const comments=[{id:p.authority,date:'100',reply_count:0,comment_text:'AUTHORITY_GRANTED '+p.code+' — fixture'}];
  for(let j=1;j<counts[id];j++)comments.unshift({id:String(8500000+(++serial)),date:String(100+serial),reply_count:0,comment_text:'Synthetic fixture history'});
  history.set(id,comments);
}
for(const [id,groups] of Object.entries({'14ym01uvycx':[1,1],'14ym01uz18p':[1],'14ym01ure5x':[1],'14ym01ukufq':[1,1],'14ym01uedtu':[1,1,1,1,1],'14ym01v2a7x':[...Array(17).fill(2),...Array(7).fill(1)]})){
  groups.forEach((size,j)=>{const c=history.get(id)[j];c.reply_count=size;replyMap.set(c.id,Array.from({length:size},(_,i)=>({id:c.id+'-'+i,date:String(600+i),reply_count:0,comment_text:'Synthetic reply'})));});
}
const publicClient=await build({stdin:{contents:`import {runClickUpCoordinator} from '../src/tools/clickup-coordinator.ts';
export default {async fetch(request,env){return Response.json(await runClickUpCoordinator(await request.json(),env));}}`,
  resolveDir:fileURLToPath(new URL('./',import.meta.url)),sourcefile:'portfolio-client.ts',loader:'ts'},bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:*','node:*']});
const portfolioOptions={workers:[{name:'portfolio-client',modules:true,script:publicClient.outputFiles[0].text,compatibilityDate:'2026-07-02',
  serviceBindings:{CLICKUP_COORDINATOR:{name:'blindmotion-coordinator-staging',entrypoint:'CoordinatorClickUpAccess'}}},
  {name:'blindmotion-coordinator-staging',modules:true,script:bundled.outputFiles[0].text,compatibilityDate:'2026-07-02',
  durableObjects:{VERDICTS:{className:'VerdictLedger',useSQLite:true}},
  bindings:{CLICKUP_READ_TOKEN:'private-api-read',CLICKUP_PROJECTION_TOKEN:'private-api-write'},
  outboundService:async request=>{
    const u=new URL(request.url);portfolioTrace.push({method:request.method,path:u.pathname,at:Date.now()});assert.equal(u.origin,'https://api.clickup.com');
    assert.equal(request.headers.get('Authorization'),request.method==='GET'?'private-api-read':'private-api-write');
    if(u.pathname===PANEL){
      if(request.method==='PUT'){fixturePanel=(await request.json()).content;return new Response(null,{status:204});}
      assert.equal(request.method,'GET');return Response.json({id:'8cq1kxu-436',content:fixturePanel});
    }
    assert.equal(request.method,'GET');
    if(u.pathname==='/api/v2/list/'+PORTFOLIO+'/task')return Response.json({tasks});
    if(u.pathname==='/api/v2/list/'+PORTFOLIO)return Response.json({id:PORTFOLIO,content:'Synthetic portfolio'});
    if(u.pathname==='/api/v2/task/14ym01uz1g4')return Response.json({id:'14ym01uz1g4',name:'Stage5',list:{id:'source-home'},description:'Synthetic heartbeat'});
    const t=/^\/api\/v2\/task\/([^/]+)$/.exec(u.pathname);
    if(t){const record=tasks.find(x=>x.id===t[1]);assert.ok(record,'Unexpected task');return Response.json(record);}
    const c=/^\/api\/v2\/task\/([^/]+)\/comment$/.exec(u.pathname),reply=/^\/api\/v2\/comment\/([^/]+)\/reply$/.exec(u.pathname);
    const rows=c?(c[1]==='14ym01uz1g4'?heartbeatHistory:history.get(c[1])):reply?replyMap.get(reply[1]):null;assert.ok(rows,'Unexpected path '+u.pathname);
    const start=u.searchParams.get('start_id');const offset=start?rows.findIndex(x=>x.id===start)+1:0;
    if(start)assert.ok(offset>0);return Response.json({comments:rows.slice(offset,offset+25)});
  }}]};
const portfolioMf=new runtime.Miniflare(runtime.convertV4MiniflareOptions?runtime.convertV4MiniflareOptions(portfolioOptions):portfolioOptions);
try {
  const client=await portfolioMf.getWorker('portfolio-client');
  const response=await client.fetch('https://client.invalid/',{method:'POST',body:JSON.stringify({action:'snapshot',scope:'portfolio'})});
  assert.equal(response.status,200);const r=await response.json();
  assert.equal(r.complete,true);assert.equal(r.projects.length,8);assert.equal(r.api_requests,75);assert.deepEqual(r.segment_requests,{core:21,staff:34,extended:20});assert.equal(r.heartbeat.comments.length,29);
  assert.equal(r.projects.reduce((n,p)=>n+p.comments.length,0),558);assert.equal(r.projects.reduce((n,p)=>n+Object.values(p.replies).flat().length,0),52);
  assert.equal(r.projects.every(p=>p.authority.admitted),true);assert.equal(r.projects.filter(p=>p.authority.report_write_allowlisted).length,3);
  assert.equal(portfolioTrace.filter(t=>t.path==='/api/v2/list/'+PORTFOLIO+'/task').length,1);assert.equal(portfolioTrace.length,75);
  assert.equal(r.write_performed,false);assert.ok(portfolioTrace.every(t=>t.method==='GET'));
  const call=input=>client.fetch('https://client.invalid/',{method:'POST',body:JSON.stringify(input)}).then(x=>x.json());
  const preview=await call({action:'preview_report',resource:{kind:'panel'},expected_sha256:r.panel.sha256,edits:[{find:'Synthetic panel',replace:'Verified synthetic panel'}]});
  assert.equal(preview.api_requests,1);assert.equal(preview.state,'preview');
  const report=await call({action:'apply_report',plan_sha256:preview.plan_sha256,request_id:'native_full_portfolio_panel',confirmation:'CONFIRM CLICKUP COORDINATOR REPORT'});
  assert.equal(report.verified,true);assert.equal(report.api_requests,3);assert.equal(portfolioTrace.length,79);
  assert.ok(portfolioTrace.every(t=>portfolioTrace.filter(x=>x.at>t.at-60000&&x.at<=t.at).length<=60),'actual rolling 60-second trace cap');
  assert.equal(portfolioTrace.filter(t=>t.method==='PUT').length,1);assert.equal(portfolioTrace.at(-1).method,'GET');
  assert.ok(fixturePanel.endsWith('KEEP AUDIT'));
  console.log('PASS: public portfolio snapshot via three private native RPCs; 21+34+20 GETs, eight originals, complete 558 comments and 52 replies, one registry read, unchanged write allowlist; preview and verify one synthetic panel PUT within 60 rolling requests.');
} finally {await portfolioMf.dispose();}
