import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Miniflare } from 'miniflare';
import { observationKey } from '../coordinator.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const config=JSON.parse(await readFile(join(root,'wrangler.jsonc'),'utf8'));
const base=JSON.parse(await readFile(join(root,'commissioning/notification-hosted-job.json'),'utf8'));
delete base.failureRecovery;
const workflow=config.workflows.find(w=>w.binding==='RECEIPT_VERIFICATION');
const cases=[];
for(const mode of ['transient-source','lost-projection-ack']) {
  const job={...base,jobId:'bm-stage5-hosted-'+(mode==='transient-source'?'transient':'lost-ack')+'-native',commissioningFault:mode};
  const digest=await observationKey(job),now=Date.now(),comments=[],requests=[];
  let posts=0,sourceReads=0;
  const mf=new Miniflare({name:config.name,modules:true,modulesRoot:root,scriptPath:join(root,config.main),compatibilityDate:config.compatibility_date,
    cf:false,host:'127.0.0.1',workflows:{[workflow.binding]:{name:workflow.name,className:workflow.class_name}},
    durableObjects:{VERDICTS:{className:'VerdictLedger',useSQLite:true}},
    bindings:{ALLOWED_CLICKUP_TASK_IDS:job.taskId,CLICKUP_PROJECTION_TASK_ID:'14ym01uz1g2',CLICKUP_READ_TOKEN:'fixture-read',CLICKUP_PROJECTION_TOKEN:'fixture-write',
      HOSTED_FAULT_REGISTRATION:JSON.stringify({opensAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+300000).toISOString(),jobs:[{jobId:job.jobId,digest,mode}]})},
    outboundService:async request=>{
      const u=new URL(request.url);assert.equal(u.origin,'https://api.clickup.com');
      assert.ok([`/api/v2/task/${job.taskId}/comment`,'/api/v2/task/14ym01uz1g2/comment'].includes(u.pathname));
      requests.push({method:request.method,path:u.pathname});
      if(request.method==='POST'){
        assert.equal(u.pathname,'/api/v2/task/14ym01uz1g2/comment');assert.equal(++posts,1);
        const body=await request.json();comments.push({id:'8101',date:String(Date.now()),comment_text:body.comment_text});
        return Response.json({id:'8101'});
      }
      assert.equal(request.method,'GET');
      if(u.pathname.includes(job.taskId)){sourceReads++;return Response.json({comments:[]});}
      return Response.json({comments});
    }});
  try {
    const env=await mf.getBindings();const instance=await env[workflow.binding].create({id:job.jobId,params:job});
    const deadline=Date.now()+60000;let completed;
    while(Date.now()<deadline){const s=await instance.status();if(s.status==='errored')throw Error(JSON.stringify(s));if(s.status==='complete'){completed=s;break;}await delay(150);}
    assert.ok(completed,'Workflow must complete without operator events');
    assert.equal(completed.output.state,'missed_dispatch');assert.equal(completed.output.projection.commentId,'8101');
    assert.equal(posts,1);assert.equal(sourceReads,1);
    const fault=completed.output.commissioning.faults[0];
    assert.equal(fault.point,mode);assert.equal(fault.digest,digest);assert.equal(fault.calls,mode==='transient-source'?3:1);
    if(mode==='lost-projection-ack'){assert.equal(fault.evidence.commentId,'8101');assert.equal(fault.evidence.httpStatus,200);}
    const duplicates=await env[workflow.binding].createBatch([{id:job.jobId,params:job}]);
    assert.ok(duplicates.every(i=>i.id===job.jobId));assert.deepEqual((await instance.status()).output,completed.output);
    assert.equal(posts,1);assert.equal(sourceReads,1);
    cases.push({mode,jobId:job.jobId,sourceReads,targetPosts:posts,requests,output:completed.output});
    console.error('Verified native controlled fault: '+mode);
  } finally { await mf.dispose(); }
}
console.log(JSON.stringify({environment:'local workerd, real Workflow/SQLite execution, simulated ClickUp network',cases},null,2));
