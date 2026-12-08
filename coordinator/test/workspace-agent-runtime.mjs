import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Miniflare } from "miniflare";
import { workerMarker } from "../workspace-agent.mjs";

const root=fileURLToPath(new URL("../",import.meta.url));
const config=JSON.parse(await readFile(join(root,"wrangler.jsonc"),"utf8"));
const w=config.workflows.find(w=>w.binding==="PR_INSPECTION");
const job={jobId:"fixture-workspace-native-1",repo:"Example/approved",pr:279};
const target="14ym01uz1g2",triggerId="agtch_fixture",comments=[],operations=new Map(),trace=[];
const source={number:279,html_url:"https://github.com/Example/approved/pull/279",merged:true,
  merge_commit_sha:"d".repeat(40),merged_at:"2026-01-01T00:00:00Z"};
let posts=0,acceptedRuns=0,githubReads=0;
const mf=new Miniflare({name:config.name,modules:true,modulesRoot:root,scriptPath:join(root,config.main),
  compatibilityDate:config.compatibility_date,cf:false,host:"127.0.0.1",
  workflows:{[w.binding]:{name:w.name,className:w.class_name}},
  bindings:{ALLOWED_GITHUB_REPOSITORIES:job.repo,WORKSPACE_AGENT_TRIGGER_ID:triggerId,
    WORKSPACE_AGENT_EVIDENCE_TASK_ID:target,WORKSPACE_AGENT_ACCESS_TOKEN:"fixture-agent",CLICKUP_READ_TOKEN:"fixture-clickup"},
  outboundService:async request=>{
    const url=new URL(request.url);trace.push({method:request.method,origin:url.origin,path:url.pathname});
    if(url.origin==="https://api.chatgpt.com"&&request.method==="POST"){
      posts++;assert.equal(url.pathname,`/v1/workspace_agents/${triggerId}/trigger`);
      assert.equal(request.headers.get("OpenAI-Beta"),"workspace_agent_runs=v1");
      const key=request.headers.get("Idempotency-Key");assert.match(key,/^bm-[0-9a-f]{64}$/);
      const body=await request.json();assert.equal(body.conversation_key,key);
      if(!operations.has(key)){
        acceptedRuns++;const assignment=JSON.parse(body.input.split("\n").find(line=>line.startsWith("{")));
        const report={...assignment,url:source.html_url+(assignment.attempt===1?"wrong":""),merged:true,mergeCommit:source.merge_commit_sha};
        comments.push({id:String(900+acceptedRuns),date:String(Date.now()),comment_text:workerMarker(assignment)+"\n"+JSON.stringify(report)});
        operations.set(key,{agent_trigger_run_id:`apirun_${acceptedRuns}`,conversation_url:`https://chatgpt.com/c/fixture-${acceptedRuns}`});
        if(acceptedRuns===1)return new Response("Simulated lost acknowledgement after accepted trigger",{status:503});
      }
      return Response.json(operations.get(key),{status:202});
    }
    assert.equal(request.method,"GET");
    if(url.origin==="https://api.chatgpt.com"){
      const id=url.pathname.split("/").at(-1);const run=[...operations.values()].find(r=>r.agent_trigger_run_id===id);
      assert.ok(run);return Response.json({object:"workspace_agent.trigger_run",id,api_trigger_id:triggerId,
        conversation_url:run.conversation_url,status:"completed",agent_id:"agt_fixture",created_at:1767225600,error:null});
    }
    if(url.origin==="https://api.clickup.com"){
      assert.equal(url.pathname,`/api/v2/task/${target}/comment`);return Response.json({comments});
    }
    assert.equal(request.url,`https://api.github.com/repos/${job.repo}/pulls/${job.pr}`);
    githubReads++;return Response.json(source);
  }});
try{
  const env=await mf.getBindings();await env[w.binding].create({id:job.jobId,params:job});
  const instance=await env[w.binding].get(job.jobId);let finished;const deadline=Date.now()+20000;
  while(Date.now()<deadline){const s=await instance.status();if(s.status==="errored")throw new Error(JSON.stringify(s));
    if(s.status==="complete"){finished=s;break;}await delay(100);}
  assert.ok(finished,"Workflow did not finish");assert.equal(finished.output.state,"verified");
  assert.deepEqual(finished.output.attempts.map(a=>a.check),["wrong_assignment","verified"]);
  assert.equal(acceptedRuns,2);assert.equal(posts,3);assert.equal(githubReads,2);
  assert.equal(finished.output.workerEvidence.commentId,"902");
  console.log(JSON.stringify({environment:"local workerd; simulated Workspace Agent, ClickUp and GitHub APIs; no live agent",
    jobId:job.jobId,posts,acceptedRuns,githubReads,workflowStatus:finished.status,output:finished.output,trace},null,2));
}finally{await mf.dispose();}
