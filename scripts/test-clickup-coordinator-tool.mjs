import assert from 'node:assert/strict';
import test from 'node:test';
import { runClickUpCoordinator } from '../src/tools/clickup-coordinator.ts';

test('invalid action combinations and out-of-scope targets never reach the private service',async()=>{
  let calls=0;const env={CLICKUP_COORDINATOR:{execute:async()=>{calls++;}}};
  for(const input of [
    {action:'snapshot'}, {action:'snapshot',scope:'heartbeat',task_id:'14ym01uvycx'},
    {action:'snapshot_segment',segment:'core',snapshot_id:'00000000-0000-0000-0000-000000000000'},
    {action:'snapshot',scope:'portfolio',segment:'extended',registry:{tasks:[]}},
    {action:'task',task_id:'9258'}, {action:'task',task_id:'14ym01uvycx',url:'https://untrusted.invalid'},
    {action:'read_report',resource:{kind:'panel'},scope:'portfolio'},
    {action:'read_report',resource:{kind:'task',task_id:'9258'}},
    {action:'apply_report',plan_sha256:'a'.repeat(64),request_id:'test-request'},
    {action:'evidence',task_id:'14ym01uz1g4',comment_text:'Do not change heartbeat',request_id:'test-request',confirmation:'CONFIRM CLICKUP COORDINATOR REPORT'},
  ]) await assert.rejects(runClickUpCoordinator(input,env));
  assert.equal(calls,0);
});

test('targeted report reads pass only the selected resource through to the service',async()=>{
  const input={action:'read_report',resource:{kind:'panel'}};let calls=0;
  const result={read_only:true,write_performed:false,authority_verified:false,api_requests:1,text:'Current page'};
  assert.deepEqual(await runClickUpCoordinator(input,{CLICKUP_COORDINATOR:{execute:async r=>{calls++;assert.deepEqual(r,input);return result;}}}),result);
  assert.equal(calls,1);
});

test('service absence and RPC errors are explicit without exposing transport details',async()=>{
  await assert.rejects(runClickUpCoordinator({action:'snapshot',scope:'portfolio'},{}),/unavailable; no API request/);
  const env={CLICKUP_COORDINATOR:{execute:async()=>{throw new Error('private transport secret');}}};
  await assert.rejects(runClickUpCoordinator({action:'snapshot',scope:'heartbeat'},env),error=>{
    assert.match(error.message,/reconcile any reserved write/);assert.ok(!error.message.includes('secret'));return true;
  });
});

test('complete or blocked API results retain their exact evidence rather than inventing success',async()=>{
  const requests=[];let result={complete:false,state:'blocked',condition:'api_rate_limited',retry_after_seconds:60};
  const env={CLICKUP_COORDINATOR:{execute:async input=>{requests.push(input);return result;}}};
  const blocked=await runClickUpCoordinator({action:'snapshot',scope:'portfolio'},env);
  assert.equal(blocked.complete,false);assert.equal(blocked.state,'blocked');assert.equal(blocked.condition,result.condition);
  assert.equal(blocked.retry_after_seconds,result.retry_after_seconds);assert.equal(blocked.projects,undefined);
  assert.equal(blocked.write_performed,false);
  result={complete:true,read_only:true,api_requests:2,heartbeat:{comments:[]}};
  assert.deepEqual(await runClickUpCoordinator({action:'snapshot',scope:'heartbeat'},env),result);
  assert.equal(requests.length,2);assert.equal(requests[0].action,'snapshot_segment');assert.equal(requests[0].segment,'core');
  assert.match(requests[0].snapshot_id,/^[a-f0-9-]{36}$/);assert.deepEqual(requests[1],{action:'snapshot',scope:'heartbeat'});
});

test('newly admitted IDs are task-read only; never direct report or evidence targets',async()=>{
  const ids=['14ym01v2a7x','14ym01ure5x','14ym01ukufq','14ym01uedtu','14ym01urjt9'];
  const calls=[], env={CLICKUP_COORDINATOR:{execute:async r=>{calls.push(r);return {read_only:true};}}};
  for(const id of ids){
    const read={action:'task',task_id:id};
    assert.deepEqual(await runClickUpCoordinator(read,env),{read_only:true});
    await assert.rejects(runClickUpCoordinator({action:'evidence',task_id:id,comment_text:'not allowed',request_id:'deny-test',confirmation:'CONFIRM CLICKUP COORDINATOR REPORT'},env));
    await assert.rejects(runClickUpCoordinator({action:'preview_report',resource:{kind:'task',task_id:id},expected_sha256:'0'.repeat(64),edits:[{find:'old',replace:'new'}]},env));
    await assert.rejects(runClickUpCoordinator({action:'read_report',resource:{kind:'task',task_id:id}},env));
  }
  assert.deepEqual(calls,ids.map(id=>({action:'task',task_id:id})));
});
