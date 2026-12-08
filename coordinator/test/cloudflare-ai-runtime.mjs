import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Miniflare} from 'miniflare';
import {pilotJobId,pilotRepo,pilotModel} from '../cloudflare-ai.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const config=JSON.parse(await readFile(join(root,'wrangler.jsonc'),'utf8'));
const w=config.workflows.find(w=>w.binding==='PR_INSPECTION');
const job={jobId:pilotJobId,repo:pilotRepo,pr:279};
const source={number:279,html_url:`https://github.com/${pilotRepo}/pull/279`,merged:true,merge_commit_sha:'d'.repeat(40),merged_at:'2026-01-01T00:00:00Z'};
const outputs=[];
for(const mode of ['verified','lost-ack','reconciled']){
 let calls=0,reads=0;const requests=[];
 const mf=new Miniflare({cf:false,host:'127.0.0.1',workers:[{
  name:config.name,modules:true,modulesRoot:root,scriptPath:join(root,config.main),compatibilityDate:config.compatibility_date,
  workflows:{[w.binding]:{name:w.name,className:w.class_name}},durableObjects:{VERDICTS:{className:'VerdictLedger',useSQLite:true}},
  bindings:{ALLOWED_GITHUB_REPOSITORIES:pilotRepo,CF_AI_PILOT_JOB_ID:pilotJobId,...(mode==='reconciled'?{CF_AI_RECONCILED_FENCE_FAILURE:pilotJobId+':1'}:{})},serviceBindings:{AI:{name:'fixture-inference',entrypoint:'FixtureAI'}},
  outboundService:async req=>{assert.equal(req.url,`https://api.github.com/repos/${pilotRepo}/pulls/279`);assert.equal(req.method,'GET');reads++;return Response.json(source);}
 },{
  name:'fixture-inference',modules:true,compatibilityDate:config.compatibility_date,
  script:`import {WorkerEntrypoint} from 'cloudflare:workers'; export class FixtureAI extends WorkerEntrypoint { async run(model,input) {const r=await fetch('https://fixture.invalid/infer',{method:'POST',body:JSON.stringify({model,input})});if(!r.ok)throw Error('fixture inference acknowledgement lost');return r.json();}}`,
  outboundService:async req=>{
   assert.equal(req.url,'https://fixture.invalid/infer');assert.equal(req.method,'POST');calls++;
   const {model,input}=await req.json();assert.equal(model,pilotModel);requests.push({model,maxCompletionTokens:input.max_completion_tokens,tools:input.tools??null});
   if(mode==='lost-ack')return new Response('fixture lost acknowledgement',{status:503});
   const {assignment,source:s}=JSON.parse(input.messages[1].content);
   const report={...assignment,url:s.html_url,merged:s.merged,mergeCommit:s.merge_commit_sha};
   return Response.json({id:'fixture-completion-1',created:1767225600,model,choices:[{message:{content:'```json\n'+JSON.stringify(report)+'\n```'}}],usage:{prompt_tokens:200,completion_tokens:80,total_tokens:280}});
  }
 }]});
 try{
  const env=await mf.getBindings(config.name);const spec={id:job.jobId,params:job};if(mode==='reconciled'){const prior=env.VERDICTS.get(env.VERDICTS.idFromName(job.jobId));await prior.claimInference(1);}const instance=await env[w.binding].create(spec);
  const deadline=Date.now()+20000;let finished;
  while(Date.now()<deadline){const s=await instance.status();if(s.status==='errored')throw Error(JSON.stringify(s));if(s.status==='complete'){finished=s;break;}await delay(100);}
  assert.ok(finished);assert.equal(calls,1);assert.equal(finished.output.state,mode==='lost-ack'?'blocked':'verified');
  const ledger=env.VERDICTS.get(env.VERDICTS.idFromName(job.jobId));const saved=await ledger.readInference(mode==='reconciled'?2:1);
  assert.equal(Boolean(saved),mode!=='lost-ack');if(saved)assert.equal(saved.runtime.completionId,'fixture-completion-1');
  await env[w.binding].createBatch([spec]);assert.equal(calls,1);
  outputs.push({mode,modelCalls:calls,githubReads:reads,requests,workflowStatus:finished.status,output:finished.output});
 }finally{await mf.dispose();}
}
console.log(JSON.stringify({environment:'local workerd Workflow + SQLite + fixture AI RPC binding; simulated model responses, no real inference',cases:outputs},null,2));
