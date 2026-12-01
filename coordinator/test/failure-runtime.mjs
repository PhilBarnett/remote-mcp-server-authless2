import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Miniflare } from 'miniflare';
import { assignment, receipt } from './fixture.mjs';
import { observationKey } from '../coordinator.mjs';
import { alertTask, alertAssignee } from '../notifications.mjs';
import { runPullRequest } from './pr-runtime.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const config=JSON.parse(await readFile(join(root,'wrangler.jsonc'),'utf8'));
const w=config.workflows.find(w=>w.binding==='RECEIPT_VERIFICATION');
const traces=[];
async function until(fn,label){const end=Date.now()+100000;while(Date.now()<end){const value=await fn();if(value)return value;await delay(100);}throw Error('Timed out: '+label);}
for(const mode of ['transient-source','persistent-permission','lost-write-ack']){
  const job={...assignment(),jobId:'fixture-failure-'+mode,failureRecovery:'operator-event'};
  if(mode==='persistent-permission')delete job.failureRecovery;
  const trace=[],comments=[],alerts=[];let reads=0,posts=0,alertPosts=0,alertPuts=0,restored=false;
  const mf=new Miniflare({name:config.name,modules:true,modulesRoot:root,scriptPath:join(root,config.main),compatibilityDate:config.compatibility_date,
    cf:false,host:'127.0.0.1',workflows:{[w.binding]:{name:w.name,className:w.class_name}},
    durableObjects:{VERDICTS:{className:'VerdictLedger',useSQLite:true}},
    bindings:{ALLOWED_CLICKUP_TASK_IDS:job.taskId,CLICKUP_PROJECTION_TASK_ID:'qa-project',CLICKUP_READ_TOKEN:'fixture-read',
      CLICKUP_PROJECTION_TOKEN:'fixture-write',...(mode==='persistent-permission'?{RECEIPT_RECOVERY_POLICY:'operator-event',ALERT_CLICKUP_TASK_ID:alertTask,CLICKUP_ALERT_TOKEN:'fixture-alert'}:{FAILURE_RECOVERY_JOB_ID:job.jobId})},
    outboundService:async request=>{
      const u=new URL(request.url);assert.equal(u.origin,'https://api.clickup.com');
      const source=u.pathname===`/api/v2/task/${job.taskId}/comment`;
      const alert=u.pathname===`/api/v2/task/${alertTask}/comment`;
      assert.ok(source||alert||u.pathname==='/api/v2/task/qa-project/comment'||u.pathname==='/api/v2/comment/alert-601');
      trace.push({method:request.method,path:u.pathname,restored});
      if(request.method==='PUT'){assert.equal(u.pathname,'/api/v2/comment/alert-601');alertPuts++;alerts[0].resolved=(await request.json()).resolved;return Response.json({});}
      if(alert){
        if(request.method==='POST'){alertPosts++;assert.equal(alertPosts,1);const body=await request.json();assert.equal(body.assignee,alertAssignee);assert.equal(body.notify_all,true);alerts.push({id:'alert-601',date:String(Date.now()),comment_text:body.comment_text,assignee:{id:alertAssignee},resolved:false});return new Response(null,{status:503});}
        return Response.json({comments:alerts});
      }
      if(request.method==='POST'){
        assert.equal(source,false);assert.equal(++posts,1);
        const body=await request.json();comments.push({id:'401',date:String(Date.now()),comment_text:body.comment_text});
        return mode==='lost-write-ack'?new Response(null,{status:503}):Response.json({id:'401'});
      }
      assert.equal(request.method,'GET');
      if(source){
        reads++;
        if(mode==='transient-source'&&reads===1)return new Response(null,{status:503});
        if(mode==='persistent-permission'&&!restored)return new Response(null,{status:403});
      }
      return Response.json({comments:source?[{id:receipt.id,date:String(Date.parse(receipt.createdAt)),comment_text:'RECEIPT '+job.reference}]:comments});
    }});
  try{
    const env=await mf.getBindings();const instance=await env[w.binding].create({id:job.jobId,params:job});
    const ledger=env.VERDICTS.get(env.VERDICTS.idFromName(job.jobId));
    if(mode==='persistent-permission'){
      const incident=await until(async()=>{const all=await ledger.incidents();return all.find(i=>i.state==='blocked'&&i.notification?.state==='verified_in_clickup');},'owned permission incident');
      assert.equal(incident.owner,'ChatGPT Work');assert.equal(incident.reasonCode,'http_403');assert.equal(reads,4);assert.equal(posts,0);assert.equal(alertPosts,1);assert.equal(alerts[0].resolved,false);
      await instance.pause();await until(async()=>(await instance.status()).status==='paused','paused blocked job');
      const duplicate=await env[w.binding].createBatch([{id:job.jobId,params:job}]);assert.ok(duplicate.every(i=>i.id===job.jobId));
      assert.equal(reads,4);restored=true;await instance.resume();
      await instance.sendEvent({type:'bm-failure-resume',payload:{jobId:job.jobId,digest:await observationKey(job),incidentId:incident.id,decision:'retry'}});
    }
    const finished=await until(async()=>{const s=await instance.status();if(s.status==='errored')throw Error(JSON.stringify(s));return s.status==='complete'?s:false;},'same job completion');
    assert.equal(finished.output.state,'verified');assert.equal(finished.output.projection.commentId,'401');assert.equal(posts,1);assert.equal(comments.length,1);
    const incidents=await ledger.incidents();assert.equal(incidents.length,mode==='persistent-permission'?1:0);
    if(incidents.length){assert.equal(incidents[0].state,'resolved');assert.equal(incidents[0].notification.state,'resolved_in_clickup');assert.equal(alertPosts,1);assert.equal(alertPuts,1);assert.equal(alerts[0].resolved,true);}
    traces.push({mode,jobId:job.jobId,sourceReads:reads,targetPosts:posts,alertPosts,alertPuts,incidents,output:finished.output,trace});
    console.error('Verified local workerd case: '+mode);
  }finally{await mf.dispose();}
}
let workerCalls=0;
const workerJob={jobId:'fixture-disappeared-worker',repo:'Example/approved',pr:279};
const disappeared=await runPullRequest(workerJob,async()=>{workerCalls++;throw Error('simulated disconnected worker');},()=>assert.fail('No evidence to verify'));
assert.equal(workerCalls,1);assert.equal(disappeared.state,'blocked');assert.equal(disappeared.owner,'ChatGPT Work');
assert.equal(disappeared.automaticRedispatch,false);assert.equal(disappeared.runtime,null);
traces.push({mode:'disappeared-worker',jobId:workerJob.jobId,workerCalls,output:disappeared,
  limitation:'Owned blocker proven; resumption requires a correlated worker handle or independently reconciled evidence. Not implemented for this legacy service.'});
console.log(JSON.stringify({environment:'local workerd with simulated ClickUp and worker transports; no hosted run or AI worker',cases:traces},null,2));
