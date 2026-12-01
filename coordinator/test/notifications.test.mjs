import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {initAlerts,readAlert,claimAlert,notifyIncident,resolveIncidentAlert,alertBody,alertTask,alertAssignee} from '../notifications.mjs';
const incident={id:'a'.repeat(64),jobId:'fixture-notification-1',digest:'b'.repeat(64),step:'inspect-'+'c'.repeat(64),owner:'ChatGPT Work',attemptsPerCycle:4,reasonCode:'http_403'};
const env={ALERT_CLICKUP_TASK_ID:alertTask,CLICKUP_ALERT_TOKEN:'fixture-token'};
function harness(mode='normal'){
 const db=new DatabaseSync(':memory:');const sql={exec(q,...a){const s=db.prepare(q);return s.columns().length?s.all(...a):(s.run(...a),[]);}};initAlerts(sql);
 const ledger={readAlert:id=>readAlert(sql,id),claimAlert:(...a)=>claimAlert(sql,...a)};
 const comments=[],requests=[];let posts=0,puts=0;
 const fetcher=async(url,opts)=>{
  requests.push({url,method:opts.method??'GET'});
  if(opts.method==='POST'){
   posts++;const body=JSON.parse(opts.body);assert.equal(body.assignee,alertAssignee);assert.equal(body.notify_all,true);assert.equal(opts.redirect,'manual');
   if(mode!=='lost-empty')comments.push({id:'501',date:'1767225600000',comment_text:body.comment_text,assignee:{id:alertAssignee},resolved:false});
   if(mode==='lost-accepted'||mode==='lost-empty')throw Error('lost response');return Response.json({id:'501'});
  }
  if(opts.method==='PUT'){
   puts++;comments[0].resolved=JSON.parse(opts.body).resolved;
   if(mode==='lost-resolve')throw Error('lost response');return Response.json({});
  }
  return Response.json({comments});
 };
 const step={async do(_n,...a){const limit=typeof a[0]==='object'?a[0].retries?.limit??0:0;for(let i=0;;i++)try{return await a.at(-1)();}catch(e){if(i>=limit)throw e;}}};
 return {db,ledger,comments,requests,fetcher,step,get posts(){return posts;},get puts(){return puts;}};
}
test('one assigned alert is independently read back and reused',async()=>{
 const h=harness();const a=await notifyIncident(incident,env,h.ledger,h.step,h.fetcher);
 assert.equal(a.state,'verified_in_clickup');assert.equal(a.assigneeId,alertAssignee);assert.equal(a.createdAt,'2026-01-01T00:00:00.000Z');
 await notifyIncident({...incident,reasonCode:'http_500'},env,h.ledger,h.step,h.fetcher);assert.equal(h.posts,1);
 assert.ok(h.comments[0].comment_text.includes('Owner: ChatGPT Work'));h.db.close();
});
test('a lost accepted alert acknowledgement is recovered without another POST',async()=>{
 const h=harness('lost-accepted');const a=await notifyIncident(incident,env,h.ledger,h.step,h.fetcher);
 assert.equal(a.commentId,'501');assert.equal(h.posts,1);h.db.close();
});
test('an uncertain invisible alert never permits a second POST',async()=>{
 const h=harness('lost-empty');for(let i=0;i<2;i++)await assert.rejects(()=>notifyIncident(incident,env,h.ledger,h.step,h.fetcher),/reconcile/);
 assert.equal(h.posts,1);h.db.close();
});
test('an alert cannot route to another task or recipient',async()=>{
 const h=harness();await assert.rejects(()=>notifyIncident(incident,{...env,ALERT_CLICKUP_TASK_ID:'other'},h.ledger,h.step,h.fetcher),/fixed staging/);
 assert.throws(()=>h.ledger.claimAlert(incident.id,alertTask,1,'x'),/Unapproved/);assert.equal(h.requests.length,0);h.db.close();
});
test('a conflicting or unassigned alert fails verification',async()=>{
 const h=harness();h.comments.push({id:'502',date:'1767225600000',comment_text:alertBody(incident),assignee:null});
 await assert.rejects(()=>notifyIncident(incident,env,h.ledger,h.step,h.fetcher),/unassigned/);assert.equal(h.posts,0);h.db.close();
});
test('resolution updates the same alert and reads back after lost acknowledgement',async()=>{
 const h=harness('lost-resolve');await notifyIncident(incident,env,h.ledger,h.step,h.fetcher);
 const a=await resolveIncidentAlert(incident,env,h.ledger,h.step,h.fetcher);assert.equal(a.state,'resolved_in_clickup');assert.equal(h.puts,1);assert.equal(h.posts,1);h.db.close();
});
test('arbitrary exception text and step data cannot become an alert',()=>{
 assert.throws(()=>alertBody({...incident,reasonCode:'private token'}),/Invalid/);
 assert.ok(!alertBody({...incident,reason:'private token',next:'injected destination'}).includes('private token'));
});
