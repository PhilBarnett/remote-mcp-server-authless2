import { commentPages } from './receipt.mjs';
import { alertTask } from './notifications.mjs';

export const heartbeatMarker='HEARTBEAT BM-COORDINATOR-STAGING';
export const heartbeatSource='14ym01uz1hf';
const conditions=new Set(['ok','policy_not_configured','source_not_allowed','missing_dependency_credential','source_probe_unconfirmed','source_http_401','source_http_403','source_http_429','source_http_500','source_http_502','source_http_503','source_http_504']);
const iso=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)&&Number.isFinite(Date.parse(value));

export function parseHeartbeat(body){
  if(typeof body!=='string'||!body.startsWith(heartbeatMarker+'\n'))throw Error('Invalid heartbeat marker');
  const r=JSON.parse(body.slice(heartbeatMarker.length+1));
  const keys=['schema','runtime','worker','version','scheduledAt','checkedAt','status','condition','sourceTask','recoveryPolicy','probe'];
  if(Object.keys(r).sort().join(',')!==keys.sort().join(',')||r.schema!==1||r.runtime!=='cloudflare_workers_cron'||
    r.worker!=='blindmotion-coordinator-staging'||!/^\d+\.\d+\.\d+$/.test(r.version)||!iso(r.scheduledAt)||!iso(r.checkedAt)||
    !['ready','degraded'].includes(r.status)||!conditions.has(r.condition)||r.sourceTask!==heartbeatSource||
    !['operator-event','disabled'].includes(r.recoveryPolicy)||r.probe!=='coordinator_and_clickup_only'||
    (r.status==='ready'&&(r.condition!=='ok'||r.recoveryPolicy!=='operator-event'))){throw Error('Invalid heartbeat report');}
  return r;
}
const bodyFor=r=>heartbeatMarker+'\n'+JSON.stringify(r);

export function assessHeartbeat(comments,now=Date.now(),maxAgeMs=45*60000){
  if(!Array.isArray(comments)||!Number.isFinite(now))throw Error('Missing observer input');
  const matching=comments.filter(c=>c.comment_text?.split('\n',1)[0]===heartbeatMarker);
  if(matching.length!==1)return {state:matching.length?'conflict':'missing',commentIds:matching.map(c=>String(c.id))};
  const comment=matching[0];let report;try{report=parseHeartbeat(comment.comment_text.trimEnd());}catch{return {state:'invalid',commentId:String(comment.id)};}
  const checked=Date.parse(report.checkedAt),scheduled=Date.parse(report.scheduledAt),ageMs=now-checked;
  const evidence={commentId:String(comment.id),checkedAt:report.checkedAt,scheduledAt:report.scheduledAt,ageSeconds:Math.floor(ageMs/1000),condition:report.condition};
  if(checked>now+5*60000||scheduled>checked||checked-scheduled>15*60000)return {state:'clock_conflict',...evidence};
  if(ageMs>maxAgeMs)return {state:'stale',...evidence};
  return {state:report.status==='ready'?'healthy':'degraded',...evidence};
}

export function heartbeatDue(scheduledTime,env,now=Date.now()){
  if(env.HEARTBEAT_ENABLED!=='true')return false;
  if(!Number.isFinite(scheduledTime)||!Number.isFinite(now)||scheduledTime%60000!==0||scheduledTime>now+5000)throw Error('Invalid heartbeat tick');
  if(now-scheduledTime>15*60000)return false;
  if(scheduledTime%(15*60000)===0)return true;
  const until=Date.parse(env.HEARTBEAT_COMMISSIONING_UNTIL);
  return Number.isFinite(until)&&now<=until&&until-now<=30*60000;
}
// Cloudflare's ScheduledController timestamp can carry seconds within a Cron
// minute. Canonicalise that authenticated platform event once at the boundary;
// internal cadence/reservation checks still require an exact UTC minute.
export function canonicalHeartbeatTick(scheduledTime,now=Date.now()){
  if(!Number.isSafeInteger(scheduledTime)||scheduledTime<=0||!Number.isFinite(now)||scheduledTime>now+5000)throw Error('Invalid heartbeat tick');
  return Math.floor(scheduledTime/60000)*60000;
}
export function heartbeatFailureCode(error){
  const known={
    'Invalid heartbeat tick':'invalid_scheduled_time',
    'Configure fixed heartbeat target and credential':'target_not_configured',
    'Unconfirmed heartbeat creation; reconcile before any further POST':'creation_unconfirmed',
    'Heartbeat creation acknowledgement unconfirmed':'creation_unconfirmed',
    'Heartbeat update acknowledgement unconfirmed':'update_unconfirmed',
    'Heartbeat failed independent readback':'readback_unconfirmed',
    'Duplicate heartbeat requires reconciliation':'duplicate_heartbeat',
    'Restore the original heartbeat comment':'original_comment_missing'
  };
  return Object.hasOwn(known,error?.message)?known[error.message]:'unclassified_heartbeat_failure';
}
export function initHeartbeat(sql){sql.exec('CREATE TABLE IF NOT EXISTS heartbeat_projection (singleton INTEGER PRIMARY KEY CHECK(singleton=1), comment_id TEXT, birth_body TEXT NOT NULL, pending_body TEXT NOT NULL, pending_scheduled INTEGER NOT NULL, verified_body TEXT, verified_scheduled INTEGER)');}
export function readHeartbeat(sql){return [...sql.exec('SELECT * FROM heartbeat_projection WHERE singleton=1')][0]??null;}
export function claimHeartbeat(sql,body,scheduled){parseHeartbeat(body);return [...sql.exec('INSERT INTO heartbeat_projection(singleton,birth_body,pending_body,pending_scheduled) VALUES (1,?,?,?) ON CONFLICT(singleton) DO NOTHING RETURNING singleton',body,body,scheduled)].length===1;}
export function pinHeartbeatComment(sql,id){if(!/^\d+$/.test(String(id)))throw Error('Invalid heartbeat comment ID');const rows=[...sql.exec('UPDATE heartbeat_projection SET comment_id=? WHERE singleton=1 AND (comment_id IS NULL OR comment_id=?) RETURNING singleton',String(id),String(id))];if(rows.length!==1)throw Error('Heartbeat comment identity conflict');}
export function stageHeartbeat(sql,id,body,scheduled){parseHeartbeat(body);const rows=[...sql.exec('UPDATE heartbeat_projection SET pending_body=?,pending_scheduled=? WHERE singleton=1 AND comment_id=? RETURNING singleton',body,scheduled,String(id))];if(rows.length!==1)throw Error('Missing heartbeat reservation');}
export function verifyHeartbeat(sql,id,body,scheduled){parseHeartbeat(body);const rows=[...sql.exec('UPDATE heartbeat_projection SET verified_body=?,verified_scheduled=? WHERE singleton=1 AND comment_id=? AND pending_body=? AND pending_scheduled=? RETURNING singleton',body,scheduled,String(id),body,scheduled)];if(rows.length!==1)throw Error('Heartbeat verification identity conflict');}

async function locate(token,fetcher){
  const found=[];let pages=0;
  for await(const comments of commentPages(alertTask,token,fetcher)){
    if(++pages>10)throw Error('Heartbeat target read budget exhausted');
    for(const c of comments)if(c.comment_text?.split('\n',1)[0]===heartbeatMarker){parseHeartbeat(c.comment_text.trimEnd());found.push(c);}
  }
  if(found.length>1)throw Error('Duplicate heartbeat requires reconciliation');
  return found[0]??null;
}

async function reportFor(scheduled,env,fetcher,now){
  let condition='ok';
  if(env.RECEIPT_RECOVERY_POLICY!=='operator-event')condition='policy_not_configured';
  else if(!(env.ALLOWED_CLICKUP_TASK_IDS??'').split(',').map(x=>x.trim()).includes(heartbeatSource))condition='source_not_allowed';
  else if(!env.CLICKUP_READ_TOKEN||!env.CLICKUP_PROJECTION_TOKEN)condition='missing_dependency_credential';
  if(condition==='ok'){
    try{
      const response=await fetcher('https://api.clickup.com/api/v2/task/'+heartbeatSource+'/comment',{redirect:'manual',headers:{Authorization:env.CLICKUP_READ_TOKEN}});
      if(!response.ok)condition=conditions.has('source_http_'+response.status)?'source_http_'+response.status:'source_probe_unconfirmed';
      else if(!Array.isArray((await response.json()).comments))condition='source_probe_unconfirmed';
    }catch{condition='source_probe_unconfirmed';}
  }
  return {schema:1,runtime:'cloudflare_workers_cron',worker:'blindmotion-coordinator-staging',version:'0.9.0',scheduledAt:new Date(scheduled).toISOString(),checkedAt:new Date(now).toISOString(),status:condition==='ok'?'ready':'degraded',condition,sourceTask:heartbeatSource,recoveryPolicy:env.RECEIPT_RECOVERY_POLICY==='operator-event'?'operator-event':'disabled',probe:'coordinator_and_clickup_only'};
}

// Called serially by the dedicated health Durable Object. Initial POSTs have a
// durable reservation; later ticks PUT/read back the same comment, not a feed.
export async function publishHeartbeat(scheduled,env,ledger,fetcher=fetch,now=Date.now()){
  if(!heartbeatDue(scheduled,env,now))return {state:'not_due'};
  if(env.ALERT_CLICKUP_TASK_ID!==alertTask||!env.CLICKUP_ALERT_TOKEN)throw Error('Configure fixed heartbeat target and credential');
  const token=env.CLICKUP_ALERT_TOKEN;
  const timed=(url,options={})=>fetcher(url,{...options,signal:AbortSignal.timeout(10000)});
  let reservation=await ledger.readHeartbeat();
  if(reservation?.verified_scheduled>=scheduled)return {state:'already_verified',commentId:reservation.comment_id,scheduledAt:new Date(reservation.verified_scheduled).toISOString()};
  let existing=await locate(token,timed);
  if(!reservation&&existing)throw Error('Unregistered heartbeat marker requires reconciliation');
  if(reservation&&!reservation.comment_id){
    if(!existing)throw Error('Unconfirmed heartbeat creation; reconcile before any further POST');
    if(existing.comment_text.trimEnd()!==reservation.birth_body)throw Error('Conflicting heartbeat birth record');
    await ledger.pinHeartbeatComment(String(existing.id));reservation=await ledger.readHeartbeat();
  }
  if(reservation?.comment_id&&(!existing||String(existing.id)!==reservation.comment_id))throw Error('Restore the original heartbeat comment');
  const report=await reportFor(scheduled,env,timed,now);
  let body=reservation?.pending_scheduled===scheduled?reservation.pending_body:bodyFor(report);
  if(!reservation){
    if(!await ledger.claimHeartbeat(body,scheduled))throw Error('Heartbeat creation already reserved');
    const response=await timed('https://api.clickup.com/api/v2/task/'+alertTask+'/comment',{method:'POST',redirect:'manual',headers:{Authorization:token,'Content-Type':'application/json'},body:JSON.stringify({comment_text:body,notify_all:false})});
    if(!response.ok)throw Error('Heartbeat creation acknowledgement unconfirmed');
    const result=await response.json();await ledger.pinHeartbeatComment(String(result.id??''));
    reservation=await ledger.readHeartbeat();
  }else{
    await ledger.stageHeartbeat(reservation.comment_id,body,scheduled);
    if(existing.comment_text.trimEnd()!==body){
      const response=await timed('https://api.clickup.com/api/v2/comment/'+reservation.comment_id,{method:'PUT',redirect:'manual',headers:{Authorization:token,'Content-Type':'application/json'},body:JSON.stringify({comment_text:body})});
      if(!response.ok)throw Error('Heartbeat update acknowledgement unconfirmed');
    }
  }
  const stored=await locate(token,timed);
  if(!stored||String(stored.id)!==reservation.comment_id||stored.comment_text.trimEnd()!==body)throw Error('Heartbeat failed independent readback');
  await ledger.verifyHeartbeat(reservation.comment_id,body,scheduled);
  return {state:'verified_in_clickup',commentId:reservation.comment_id,report:parseHeartbeat(body)};
}
