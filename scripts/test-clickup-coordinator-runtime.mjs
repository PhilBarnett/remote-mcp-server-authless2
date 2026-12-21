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
  console.log('PASS: fixed Staff task read through native transport; writes denied');
  console.log('PASS: private Worker RPC → Durable Object SQLite; scoped reads; empty-ack/escaped reporting independently verified; reserved write reconciled without replay; public fetch404; unrelated target denied.');
} finally {await mf.dispose();}
