import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Miniflare } from 'miniflare';
import { assessHeartbeat } from '../heartbeat.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const config=JSON.parse(await readFile(join(root,'wrangler.jsonc'),'utf8'));
const comments=[],trace=[];let posts=0,puts=0,reads=0;
const now=Date.now(),tick=Math.floor(now/60000)*60000-120000;
const mf=new Miniflare({name:config.name,modules:true,modulesRoot:root,scriptPath:join(root,config.main),compatibilityDate:config.compatibility_date,cf:false,host:'127.0.0.1',
 durableObjects:{VERDICTS:{className:'VerdictLedger',useSQLite:true}},
 bindings:{HEARTBEAT_ENABLED:'true',HEARTBEAT_COMMISSIONING_UNTIL:new Date(now+300000).toISOString(),RECEIPT_RECOVERY_POLICY:'operator-event',ALLOWED_CLICKUP_TASK_IDS:'14ym01uz1hf',ALERT_CLICKUP_TASK_ID:'14ym01uz1g4',CLICKUP_READ_TOKEN:'fixture-read',CLICKUP_PROJECTION_TOKEN:'fixture-write',CLICKUP_ALERT_TOKEN:'fixture-alert'},
 outboundService:async request=>{
  const u=new URL(request.url);assert.equal(u.origin,'https://api.clickup.com');trace.push({method:request.method,path:u.pathname});
  if(u.pathname==='/api/v2/task/14ym01uz1hf/comment'){reads++;return Response.json({comments:[]});}
  if(request.method==='POST'){assert.equal(u.pathname,'/api/v2/task/14ym01uz1g4/comment');assert.equal(++posts,1);const body=await request.json();assert.equal(body.notify_all,false);comments.push({id:'9201',date:String(now),comment_text:body.comment_text});return new Response(null,{status:503});}
  if(request.method==='PUT'){assert.equal(u.pathname,'/api/v2/comment/9201');puts++;comments[0].comment_text=(await request.json()).comment_text;return Response.json({});}
  assert.equal(u.pathname,'/api/v2/task/14ym01uz1g4/comment');return Response.json({comments});
 }});
try{
 const service=await mf.getWorker();const env=await mf.getBindings();const ledger=env.VERDICTS.get(env.VERDICTS.idFromName('coordinator-health-staging'));
 await Promise.all([service.scheduled({scheduledTime:new Date(tick+27000),cron:'* * * * *'}),service.scheduled({scheduledTime:new Date(tick+28000),cron:'* * * * *'})]);
 assert.equal(posts,1);assert.equal(puts,0);assert.equal((await ledger.readHeartbeat()).comment_id,'9201');
 assert.equal(assessHeartbeat(comments,Date.now()).state,'healthy');
 await service.scheduled({scheduledTime:new Date(tick+87000),cron:'* * * * *'});
 assert.equal(posts,1);assert.equal(puts,1);assert.equal(comments.length,1);assert.equal((await ledger.readHeartbeat()).verified_scheduled,tick+60000);
 assert.equal((await service.fetch('https://worker.invalid/')).status,404);
 console.log(JSON.stringify({environment:'local workerd Cron and SQLite; simulated ClickUp API',posts,puts,sourceProbes:reads,assessment:assessHeartbeat(comments,Date.now()),ledger:await ledger.readHeartbeat(),trace},null,2));
}finally{await mf.dispose();}
