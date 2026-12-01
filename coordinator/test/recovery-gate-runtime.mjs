import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Miniflare } from "miniflare";
import { assignment, receipt } from "./fixture.mjs";
import { observationKey } from "../coordinator.mjs";

const root=fileURLToPath(new URL("../",import.meta.url));
const config=JSON.parse(await readFile(join(root,"wrangler.jsonc"),"utf8"));
const binding=config.workflows.find(w=>w.binding==="RECEIPT_VERIFICATION");
const job={...assignment(),jobId:"fixture-gated-recovery-1",recoveryGate:"verified-checkpoint"};
const target="qa-project",comments=[],trace=[];
let sourceReads=0,posts=0,host=1;
const dir=await mkdtemp(join(tmpdir(),"bm-recovery-gate-"));
function platform(){return new Miniflare({name:config.name,modules:true,modulesRoot:root,scriptPath:join(root,config.main),
  compatibilityDate:config.compatibility_date,cf:false,host:"127.0.0.1",
  workflows:{[binding.binding]:{name:binding.name,className:binding.class_name}},
  durableObjects:{VERDICTS:{className:"VerdictLedger",useSQLite:true}},
  workflowsPersist:join(dir,"workflows"),durableObjectsPersist:join(dir,"objects"),
  bindings:{ALLOWED_CLICKUP_TASK_IDS:job.taskId,CLICKUP_PROJECTION_TASK_ID:target,
    CLICKUP_READ_TOKEN:"fixture-read",CLICKUP_PROJECTION_TOKEN:"fixture-publish",RECOVERY_TEST_JOB_ID:job.jobId},
  outboundService:async request=>{
    const url=new URL(request.url);assert.equal(url.origin,"https://api.clickup.com");
    const isSource=url.pathname===`/api/v2/task/${job.taskId}/comment`;
    assert.ok(isSource||url.pathname===`/api/v2/task/${target}/comment`);
    trace.push({host,method:request.method,path:url.pathname});
    if(request.method==="POST"){
      assert.equal(isSource,false);assert.equal(++posts,1);
      const body=await request.json();comments.push({id:"801",date:String(Date.now()),comment_text:body.comment_text});
      return Response.json({id:"801"});
    }
    assert.equal(request.method,"GET");if(isSource)sourceReads++;
    return Response.json({comments:isSource?[{id:receipt.id,date:String(Date.parse(receipt.createdAt)),comment_text:"RECEIPT "+job.reference}]:comments});
  }});}
async function until(fn,label){const end=Date.now()+20000;while(Date.now()<end){const r=await fn();if(r)return r;await delay(100);}throw new Error("Timed out: "+label);}
let mf=platform();
try{
  let env=await mf.getBindings();const spec={id:job.jobId,params:job};
  let instance=await env[binding.binding].create(spec);
  const ledger=env.VERDICTS.get(env.VERDICTS.idFromName(job.jobId));
  await until(async()=>{
    const s=await instance.status();
    if(s.status==="errored")throw new Error(JSON.stringify(s));
    const stored=await ledger.read(job.jobId);
    return stored?.result.state==="verified" && sourceReads===1;
  },"verified persisted source checkpoint");
  assert.equal((await ledger.read(job.jobId)).result.state,"verified");
  assert.equal(sourceReads,1);assert.equal(posts,0);
  await instance.pause();await until(async()=>(await instance.status()).status==="paused","platform pause");
  const duplicate=await env[binding.binding].createBatch([spec]);
  assert.ok(duplicate.length<=1);
  assert.ok(duplicate.every(item=>item.id===job.jobId));
  assert.equal((await instance.status()).status,"paused");assert.equal(posts,0);
  await mf.dispose();host=2;mf=platform();env=await mf.getBindings();instance=await env[binding.binding].get(job.jobId);
  assert.equal((await instance.status()).status,"paused");
  await instance.resume();
  await instance.sendEvent({type:"bm-stage3-resume",payload:{jobId:job.jobId,digest:await observationKey(job)}});
  const finished=await until(async()=>{const s=await instance.status();if(s.status==="errored")throw new Error(JSON.stringify(s));return s.status==="complete"?s:false;},"outstanding projection");
  assert.equal(finished.output.state,"verified");assert.equal(finished.output.projection.commentId,"801");
  await env[binding.binding].createBatch([spec]);assert.equal(posts,1);assert.equal(sourceReads,1);assert.equal(comments.length,1);
  console.log(JSON.stringify({environment:"local workerd; fixture transports only",jobId:job.jobId,
    verifiedBeforePause:true,pauseSurvivedHostRestart:true,duplicateBatchItems:duplicate.length,sourceReads,posts,
    workflowStatus:finished.status,output:finished.output,trace},null,2));
}finally{await mf.dispose();await rm(dir,{recursive:true,force:true});}
