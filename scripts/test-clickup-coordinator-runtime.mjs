import assert from 'node:assert/strict';
import * as runtime from 'miniflare';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { build } from 'esbuild';
const root=fileURLToPath(new URL('../coordinator/',import.meta.url));
const trace=[];
const bundled=await build({entryPoints:[join(root,'cloudflare.mjs')],bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:*','node:*']});
const options={workers:[{
  name:'access-client',modules:true,script:`export default {async fetch(request,env){return Response.json(await env.CLICKUP_ACCESS.execute(await request.json()));}}`,
  compatibilityDate:'2026-07-02',serviceBindings:{CLICKUP_ACCESS:{name:'blindmotion-coordinator-staging',entrypoint:'CoordinatorClickUpAccess'}},
},{name:'blindmotion-coordinator-staging',modules:true,script:bundled.outputFiles[0].text,
  compatibilityDate:'2026-07-02',durableObjects:{VERDICTS:{className:'VerdictLedger',useSQLite:true}},
  bindings:{CLICKUP_READ_TOKEN:'private-api-read',CLICKUP_PROJECTION_TOKEN:'private-api-write'},
  outboundService:async request=>{
    const url=new URL(request.url);trace.push({method:request.method,path:url.pathname});
    assert.equal(url.origin,'https://api.clickup.com');assert.equal(request.method,'GET');assert.equal(request.headers.get('Authorization'),'private-api-read');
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
  console.log('PASS: private Worker RPC → Durable Object SQLite → scoped GET-only simulated ClickUp; public fetch404; unrelated target denied.');
} finally {await mf.dispose();}
