import { commentPages } from './receipt.mjs';

export const alertTask='14ym01uz1g4';
export const alertAssignee=276682702;
const retry={retries:{limit:3,delay:'2 seconds',backoff:'exponential'},timeout:'1 minute'};
export function initAlerts(sql){
  sql.exec('CREATE TABLE IF NOT EXISTS alerts (incident_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, assignee INTEGER NOT NULL, body TEXT NOT NULL)');
}
export function readAlert(sql,id){
  const r=[...sql.exec('SELECT task_id,assignee,body FROM alerts WHERE incident_id = ?',id)][0];
  return r?{taskId:r.task_id,assigneeId:r.assignee,body:r.body}:null;
}
export function claimAlert(sql,id,taskId,assigneeId,body){
  if(taskId!==alertTask||assigneeId!==alertAssignee)throw Error('Unapproved alert destination');
  return [...sql.exec('INSERT INTO alerts VALUES (?, ?, ?, ?) ON CONFLICT(incident_id) DO NOTHING RETURNING incident_id',id,taskId,assigneeId,body)].length===1;
}
export function alertBody(incident){
  const intake=incident.step==='scheduled-assignment-intake';
  const validStep=intake||/^(inspect-[0-9a-f]{64}|record-[0-9a-f]{64}|readback-[0-9a-f]{64}|publish-project-state|verify-project-state)$/.test(incident.step);
  const validReason=intake
    ?['worker_unavailable','missed_dispatch','dispatch_unconfirmed','worker_result_unverified'].includes(incident.reasonCode)
    :/^(http_(401|403|429|5\d\d)|dependency_or_readback_failed)$/.test(incident.reasonCode);
  if(!/^[0-9a-f]{64}$/.test(incident.id)||!/^\w[\w-]{0,99}$/.test(incident.jobId)||
    !/^[0-9a-f]{64}$/.test(incident.digest)||incident.owner!=='ChatGPT Work'||
    !Number.isSafeInteger(incident.attemptsPerCycle)||incident.attemptsPerCycle<1||incident.attemptsPerCycle>4||
    !validStep||!validReason)throw Error('Invalid alert incident');
  let next=incident.step==='publish-project-state'
    ?'Restore access and reconcile the destination; an existing write reservation forbids another POST'
    :'Restore the failed dependency, then authorize resumption of this exact job';
  let resume='Resume: authenticated Cloudflare event bm-failure-resume with this job, digest, incident ID and decision retry.';
  let attemptsLabel='Attempts before escalation: ';
  if(intake){
    next='Review this registered assignment, its start window, configured worker and exact Workflow instance. Reconcile existing execution before authorizing further work';
    resume='Review the durable intake record and the original instance under this job ID.';
    attemptsLabel='Intake checks before escalation: ';
  }
  return [
    'BLOCKED '+incident.id,
    'Job: '+incident.jobId,
    'Input digest: '+incident.digest,
    'Owner: ChatGPT Work',
    'Failed step: '+incident.step,
    'Condition: '+incident.reasonCode,
    attemptsLabel+incident.attemptsPerCycle,
    'Action: '+next,
    'Response window: 24 hours',
    resume,
    'Do not create a replacement job or repeat an uncertain write.',
  ].join('\n');
}
async function locate(token,body,fetcher,resolved){
  const marker=body.split('\n',1)[0],found=new Map();
  for await(const comments of commentPages(alertTask,token,fetcher))for(const c of comments){
    if(typeof c.comment_text!=='string'||!c.id)throw Error('Incomplete alert readback');
    const text=c.comment_text.replace(/\r\n/g,'\n').trimEnd();
    if(text.split('\n',1)[0]!==marker)continue;
    if(text!==body||c.assignee?.id!==alertAssignee||!/^\d+$/.test(String(c.date)))throw Error('Conflicting or unassigned alert');
    found.set(String(c.id),{commentId:String(c.id),createdAt:new Date(Number(c.date)).toISOString(),resolved:c.resolved===true});
  }
  if(found.size>1)throw Error('Duplicate alert requires reconciliation');
  const record=[...found.values()][0]??null;
  if(record&&resolved!==undefined&&record.resolved!==resolved)throw Error('Alert resolution readback mismatch');
  return record;
}
function config(env){
  if(env.ALERT_CLICKUP_TASK_ID!==alertTask||!env.CLICKUP_ALERT_TOKEN)throw Error('Configure the fixed staging alert destination and credential');
  return env.CLICKUP_ALERT_TOKEN;
}
async function publishIncidentAlert(incident,env,ledger,fetcher){
  const token=config(env),proposed=alertBody(incident);
  const reservation=await ledger.readAlert(incident.id);
  if(reservation&&(reservation.taskId!==alertTask||reservation.assigneeId!==alertAssignee))throw Error('Restore the original alert routing');
  const body=reservation?.body??proposed;
  const existing=await locate(token,body,fetcher);
  if(existing)return existing;
  if(reservation||!await ledger.claimAlert(incident.id,alertTask,alertAssignee,body))throw Error('Unconfirmed alert write; reconcile before any further attempt');
  const r=await fetcher(`https://api.clickup.com/api/v2/task/${alertTask}/comment`,{method:'POST',redirect:'manual',
    headers:{Authorization:token,'Content-Type':'application/json'},body:JSON.stringify({comment_text:body,assignee:alertAssignee,notify_all:true})});
  if(!r.ok)throw Error('Alert acknowledgement unconfirmed ('+r.status+')');
  const result=await r.json();if(!result.id)throw Error('Missing alert acknowledgement');
  return {commentId:String(result.id)};
}
async function verifyIncidentAlert(incident,env,ledger,posted,fetcher){
  const token=config(env),proposed=alertBody(incident);
  const reservation=await ledger.readAlert(incident.id);
  const stored=await locate(token,reservation?.body??proposed,fetcher);
  if(!stored||stored.commentId!==posted.commentId)throw Error('Alert failed independent readback');
  return {state:'verified_in_clickup',taskId:alertTask,assigneeId:alertAssignee,notifyAllRequested:true,...stored};
}
export async function deliverIncidentAlert(incident,env,ledger,fetcher=fetch){
  const posted=await publishIncidentAlert(incident,env,ledger,fetcher);
  return verifyIncidentAlert(incident,env,ledger,posted,fetcher);
}
export async function notifyIncident(incident,env,ledger,step,fetcher=fetch){
  const posted=await step.do('notify-blocker-'+incident.id,retry,()=>publishIncidentAlert(incident,env,ledger,fetcher));
  return step.do('verify-blocker-'+incident.id,retry,()=>verifyIncidentAlert(incident,env,ledger,posted,fetcher));
}
export async function resolveIncidentAlertOnce(incident,env,ledger,fetcher=fetch){
  const token=config(env);
  const reservation=await ledger.readAlert(incident.id);
  if(!reservation)return {state:'no_alert_reservation'};
  const existing=await locate(token,reservation.body,fetcher);
  if(!existing)throw Error('Reconcile missing alert before resolving');
  if(!existing.resolved){
    const r=await fetcher(`https://api.clickup.com/api/v2/comment/${existing.commentId}`,{method:'PUT',redirect:'manual',
      headers:{Authorization:token,'Content-Type':'application/json'},body:JSON.stringify({comment_text:reservation.body,assignee:alertAssignee,resolved:true})});
    if(!r.ok)throw Error('Alert resolution acknowledgement unconfirmed ('+r.status+')');
  }
  const stored=await locate(token,reservation.body,fetcher,true);
  if(!stored||stored.commentId!==existing.commentId)throw Error('Resolved alert failed readback');
  return {state:'resolved_in_clickup',taskId:alertTask,...stored};
}
export async function resolveIncidentAlert(incident,env,ledger,step,fetcher=fetch){
  return step.do('resolve-blocker-'+incident.id,retry,()=>resolveIncidentAlertOnce(incident,env,ledger,fetcher));
}
