import test from "node:test";
import assert from "node:assert/strict";
import { inspectWorkspacePullRequest, workspaceConfig, triggerWorkspaceAgent,
  readAgentRun, readWorkerEvidence, workerMarker } from "../workspace-agent.mjs";

const env = {WORKSPACE_AGENT_TRIGGER_ID:"agtch_fixture",WORKSPACE_AGENT_EVIDENCE_TASK_ID:"14ym01uz1g2",
  WORKSPACE_AGENT_ACCESS_TOKEN:"fixture-agent",CLICKUP_READ_TOKEN:"fixture-clickup"};
const job = {jobId:"fixture-workspace-pr-1",repo:"Example/approved",pr:279};
const assignment = {...job,attempt:1};
const url = "https://github.com/Example/approved/pull/279";
const report = {...assignment,url,merged:true,mergeCommit:"d".repeat(40)};
const source = {number:279,html_url:url,merged:true,merge_commit_sha:report.mergeCommit,merged_at:"2026-01-01T00:00:00Z"};
const accepted = {agent_trigger_run_id:"apirun_fixture",conversation_url:"https://chatgpt.com/c/fixture"};
const completed = {object:"workspace_agent.trigger_run",id:accepted.agent_trigger_run_id,
  api_trigger_id:env.WORKSPACE_AGENT_TRIGGER_ID,conversation_url:accepted.conversation_url,status:"completed"};
function step() {return {do:async(name,config,fn)=>(fn??config)(),sleep:async()=>{}};}
function evidence(r=report,id="701") {return {id,date:"1767225600000",comment_text:workerMarker(r)+"\n"+JSON.stringify(r)};}

test("routing cannot send worker results to another ClickUp task", () => {
  assert.throws(()=>workspaceConfig({...env,WORKSPACE_AGENT_EVIDENCE_TASK_ID:"other"}), /fixed staging/);
  assert.throws(()=>workspaceConfig({...env,WORKSPACE_AGENT_TRIGGER_ID:"../../other"}), /authorized/);
});

test("ambiguous dispatch retries reuse the same target-enforced operation key", async () => {
  const seen=[];const outcomes=new Map();let acceptedCount=0;
  const transport=async(url,init)=>{
    const key=init.headers["Idempotency-Key"];seen.push({key,body:init.body,redirect:init.redirect});
    if(!outcomes.has(key)){outcomes.set(key,accepted);acceptedCount++;throw new Error("lost acknowledgement");}
    return Response.json(outcomes.get(key),{status:202});
  };
  await assert.rejects(triggerWorkspaceAgent(assignment,workspaceConfig(env),env.WORKSPACE_AGENT_ACCESS_TOKEN,transport),/lost acknowledgement/);
  const run=await triggerWorkspaceAgent(assignment,workspaceConfig(env),env.WORKSPACE_AGENT_ACCESS_TOKEN,transport);
  assert.equal(acceptedCount,1);assert.equal(seen[0].key,seen[1].key);assert.equal(seen[0].body,seen[1].body);
  assert.equal(seen[0].redirect,"manual");assert.equal(run.runId,"apirun_fixture");
});

test("a completed status for another trigger is rejected", async () => {
  const triggered={runId:"apirun_fixture",conversationUrl:accepted.conversation_url};
  await assert.rejects(readAgentRun(triggered,workspaceConfig(env),"fixture",
    async()=>Response.json({...completed,api_trigger_id:"agtch_other"})),/different/);
});

test("API completion without stored worker evidence never advances the job", async () => {
  let dispatched=0;
  const result=await inspectWorkspacePullRequest(job,job.jobId,[job.repo],step(),env,async()=>source,
    async(url,init)=>{if(init.method==="POST"){dispatched++;return Response.json(accepted,{status:202});}
      return Response.json(url.startsWith("https://api.chatgpt.com")?completed:{comments:[]});});
  assert.equal(result.state,"blocked");assert.match(result.next,/no matching stored worker evidence/);assert.equal(dispatched,1);
});

test("the wrong PR is rejected before a new independently verified attempt", async () => {
  let activeAttempt=0;let githubReads=0;
  const result=await inspectWorkspacePullRequest(job,job.jobId,[job.repo],step(),env,async()=>{githubReads++;return source;},
    async(url,init)=>{
      if(init.method==="POST"){activeAttempt++;return Response.json({...accepted,agent_trigger_run_id:`apirun_${activeAttempt}`},{status:202});}
      if(url.startsWith("https://api.chatgpt.com"))return Response.json({...completed,id:`apirun_${activeAttempt}`});
      const r={...report,attempt:activeAttempt,url:activeAttempt===1?url+"wrong":report.url};
      return Response.json({comments:[evidence(r,String(700+activeAttempt))]});
    });
  assert.equal(result.state,"verified");assert.deepEqual(result.attempts.map(a=>a.check),["wrong_assignment","verified"]);
  assert.equal(activeAttempt,2);assert.equal(githubReads,2);assert.equal(result.runtime.runId,"apirun_2");
});

test("duplicate worker comments require reconciliation", async () => {
  await assert.rejects(readWorkerEvidence(assignment,workspaceConfig(env),"fixture",
    async()=>Response.json({comments:[evidence(report,"701"),evidence(report,"702")]})),/Duplicate worker/);
});

test("a permissions refusal does not cause another dispatch", async () => {
  let calls=0;
  const result=await inspectWorkspacePullRequest(job,job.jobId,[job.repo],step(),env,async()=>source,
    async()=>{calls++;return new Response(null,{status:403});});
  assert.equal(calls,1);assert.equal(result.state,"blocked");assert.match(result.next,/403/);
});

test("an unfinished existing agent is polled within a fixed budget and is not redispatched", async () => {
  let posts=0,polls=0,sleeps=0;const s=step();s.sleep=async()=>{sleeps++;};
  const result=await inspectWorkspacePullRequest(job,job.jobId,[job.repo],s,env,async()=>source,
    async(url,init)=>{if(init.method==="POST"){posts++;return Response.json(accepted,{status:202});}
      polls++;return Response.json({...completed,status:"suspended"});});
  assert.equal(posts,1);assert.equal(polls,20);assert.equal(sleeps,19);assert.equal(result.state,"blocked");
  assert.match(result.next,/existing agent run/);
});
