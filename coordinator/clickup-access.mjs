// Private service only. Credentials remain in the existing coordinator Worker.
export const WORKSPACE = '9016758202';
export const PORTFOLIO = '1300310000015173';
export const PANEL = '/api/v3/workspaces/'+WORKSPACE+'/docs/8cq1kxu-1696/pages/8cq1kxu-436';
export const PROJECTS = Object.freeze({
  '14ym01uvycx': {code:'META-01', authority:'1300310000738590', home:'1300310000013302'},
  '14ym01ujz0n': {code:'TOTALBLOCK-02', authority:'1300310000741656', home:'1300310000004493'},
  '14ym01uz18p': {code:'PREMIUM-03', authority:'1300310000749895', home:'1300310000007606'},
});
// Five owner-admitted originals, read coverage only. Existing REPORT write allowlist
// remains PROJECTS; no added write, live business, credential, or deployment scope.
export const READ_ONLY_PROJECTS = Object.freeze({
  '14ym01v2a7x': {code:'STAFFOPS-04', authority:'1300310000815229', home:'1300310000015173'},
  '14ym01ure5x': {code:'PARTS-05', authority:'1300310000842805', home:'1300310000010584'},
  '14ym01ukufq': {code:'EQUINOX-06', authority:'1300310000842875', home:'1300310000008241'},
  '14ym01uedtu': {code:'CURTAINS-07', authority:'1300310000843026', home:'1300310000003740'},
  '14ym01urjt9': {code:'FACTORY-08', authority:'1300310000843032', home:'1300310000010612'},
});
const SUPERVISED_READ_PROJECTS = Object.freeze({...PROJECTS,...READ_ONLY_PROJECTS});
const WORKING_CHAT_FIELD = '967a443c-8816-41ce-8656-7e31f6886c8b';
const READ_TASKS = new Set([...Object.keys(SUPERVISED_READ_PROJECTS),'14ym01uz18n','14ym01uz18q','14ym01ukupm','14ym01v0mg7','14ym01uz1g4']);
const CONFIRM = 'CONFIRM CLICKUP COORDINATOR REPORT';
const MAX_BYTES = 1_500_000;
const encoder = new TextEncoder();
export class AccessError extends Error {
  constructor(condition, retryAfter = 0) { super(condition); this.condition=condition; this.retryAfter=retryAfter; }
}
const fail = condition => { throw new AccessError(condition); };
const object = value => value && typeof value==='object' && !Array.isArray(value);
function keys(value, allowed, required=[]) {
  if(!object(value)||Object.keys(value).some(k=>!allowed.includes(k))||required.some(k=>!Object.hasOwn(value,k))) fail('invalid_request');
}
function text(value,max=10000) { if(typeof value!=='string'||!value||encoder.encode(value).length>max) fail('invalid_text'); return value; }
export async function digest(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(value)))].map(b=>b.toString(16).padStart(2,'0')).join('');
}
export function initClickUp(sql) {
  sql.exec('CREATE TABLE IF NOT EXISTS clickup_access_plans (id TEXT PRIMARY KEY, payload TEXT NOT NULL, created INTEGER NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS clickup_access_writes (id TEXT PRIMARY KEY, digest TEXT NOT NULL, payload TEXT NOT NULL, result TEXT)');
  sql.exec('CREATE TABLE IF NOT EXISTS clickup_access_budget (at INTEGER NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS clickup_access_cooldown (id INTEGER PRIMARY KEY CHECK(id=1), until_ms INTEGER NOT NULL)');
}
function checkCooldown(sql,now) {
  const pause=[...sql.exec('SELECT until_ms FROM clickup_access_cooldown WHERE id=1')][0];
  if(pause?.until_ms>now)throw new AccessError('api_rate_limited',Math.ceil((pause.until_ms-now)/1000));
}
function reserveRequests(sql,now,count=1,holdMs=0) {
  checkCooldown(sql,now);
  sql.exec('DELETE FROM clickup_access_budget WHERE at<=?',now-60000);
  const b=[...sql.exec('SELECT COUNT(*) AS n FROM clickup_access_budget')][0];
  // The existing shared rolling ceiling stays at 60. Before a report mutation,
  // reserve both the PUT and its verification GET synchronously, so an
  // interleaving read cannot consume the verification slot.
  const deficit=b.n+count-60;
  if(deficit>0) {
    const release=[...sql.exec('SELECT at FROM clickup_access_budget ORDER BY at LIMIT 1 OFFSET ?',deficit-1)][0];
    throw new AccessError('api_request_budget',Math.max(1,Math.ceil((release.at+60000-now)/1000)));
  }
  const slots=[];
  for(let i=0;i<count;i++) {
    if(holdMs) {
      const at=now+holdMs;
      const [{slot}]=[...sql.exec('INSERT INTO clickup_access_budget VALUES (?) RETURNING rowid AS slot',at)];
      slots.push({slot,at});
    } else sql.exec('INSERT INTO clickup_access_budget VALUES (?)',now);
  }
  return slots;
}
function makeApi(env,sql,fetcher,clock,maxRequests=Infinity) {
  let requests=0,sourceDate=null,reserved=[];
  return {
    get requests(){return requests;}, get sourceDate(){return sourceDate;},
    reserveReportPair(){reserved.push(...reserveRequests(sql,clock(),2,30000));},
    async call(path,method='GET',body,{acknowledgementOnly=false}={}) {
      if(!path.startsWith('/api/v2/')&&!path.startsWith('/api/v3/')) fail('invalid_api_path');
      const token=method==='GET'?env.CLICKUP_READ_TOKEN:env.CLICKUP_PROJECTION_TOKEN;
      if(!token) fail(method==='GET'?'read_credential_unavailable':'report_credential_unavailable');
      if(requests>=maxRequests)fail("snapshot_segment_request_budget");
      if(reserved.length) {
        const now=clock();checkCooldown(sql,now);
        const slot=reserved.shift();
        const row=[...sql.exec('SELECT at FROM clickup_access_budget WHERE rowid=?',slot.slot)][0];
        // Held slots count against the same ceiling; re-time each to the actual
        // request start, rather than letting a slow PUT age the readback early.
        if(row?.at===slot.at&&row.at>now-60000)
          sql.exec('UPDATE clickup_access_budget SET at=? WHERE rowid=?',now,slot.slot);
        else reserveRequests(sql,now);
      } else reserveRequests(sql,clock());
      requests++;
      let response;
      try { response=await fetcher('https://api.clickup.com'+path,{method,redirect:'manual',signal:AbortSignal.timeout(12000),
        headers:{Authorization:token,Accept:'application/json','Cache-Control':'no-cache, no-store',...(body?{'Content-Type':'application/json'}:{})},
        ...(body?{body:JSON.stringify(body)}:{})}); }
      catch { fail(method==='GET'?'api_read_unavailable':'write_acknowledgement_unknown'); }
      if(response.status===429) {
        const seconds=Number(response.headers.get('Retry-After'));
        const reset=Number(response.headers.get('X-RateLimit-Reset'));
        const wait=Number.isFinite(seconds)&&seconds>0?Math.ceil(seconds):Number.isFinite(reset)&&reset*1000>clock()?Math.ceil((reset*1000-clock())/1000):60;
        sql.exec('INSERT INTO clickup_access_cooldown VALUES (1,?) ON CONFLICT(id) DO UPDATE SET until_ms=excluded.until_ms',clock()+wait*1000);
        throw new AccessError('api_rate_limited',wait);
      }
      if(!response.ok) fail('api_http_'+response.status);
      const date=response.headers.get('Date'); if(date&&Number.isFinite(Date.parse(date))) sourceDate=new Date(date).toISOString();
      // Mutation bodies are acknowledgements, never evidence of persisted content.
      // ClickUp can return an empty/non-JSON success; the caller must GET readback.
      if(acknowledgementOnly&&method!=='GET') return null;
      const raw=await response.text(); if(encoder.encode(raw).length>MAX_BYTES) fail('api_response_too_large');
      try { return JSON.parse(raw); } catch { fail('api_invalid_json'); }
    }
  };
}
const hasTruncatedMarker=value=>/\\?\[truncated\\?\]\s*$/i.test(value);
function taskShape(task,id) {
  if(!object(task)||String(task.id)!==id||typeof task.name!=='string'||!object(task.list)||!task.list.id) fail('task_identity_unverified');
  const home=SUPERVISED_READ_PROJECTS[id]?.home;
  if(home&&String(task.list.id)!==home) fail('original_home_mismatch');
  const description=task.markdown_description??task.description;
  if(typeof description!=='string') fail('task_description_unavailable');
  // Return only the specific project URL field, not arbitrary other custom fields.
  const field=Object.hasOwn(SUPERVISED_READ_PROJECTS,id)&&Array.isArray(task.custom_fields)?task.custom_fields.find(f=>f.id===WORKING_CHAT_FIELD):null;
  const working_chat={field_id:WORKING_CHAT_FIELD,field_returned:!!field,
    value:typeof field?.value==='string'?field.value:null};
  const description_truncated_marker=hasTruncatedMarker(description);
  return {id,name:task.name,description,description_truncated_marker,working_chat,status:task.status,archived:task.archived===true,home_list_id:String(task.list.id),date_updated:task.date_updated??null,url:'https://app.clickup.com/t/'+id};
}
async function readTask(api,id) {
  if(!READ_TASKS.has(id)) fail('task_not_allowlisted');
  const task=taskShape(await api.call('/api/v2/task/'+id+'?include_markdown_description=true'),id);
  return {...task,sha256:await digest(task.description)};
}
async function commentPages(api,path) {
  const all=[],seen=new Set(); let query='';
  for(let page=0;page<20;page++) {
    const r=await api.call(path+query); if(!Array.isArray(r?.comments)) fail('comments_incomplete');
    for(const c of r.comments) {
      if(!c?.id||!/^\d+$/.test(String(c.date))||typeof c.comment_text!=='string'||seen.has(String(c.id))) fail('comment_pagination_conflict');
      seen.add(String(c.id));
      // Do not return user emails, avatars, reactions or unrelated attachment URLs.
      if(!Number.isSafeInteger(c.reply_count)||c.reply_count<0)fail('reply_count_unverified');
      all.push({id:String(c.id),date:String(c.date),comment_text:c.comment_text,reply_count:c.reply_count,
        user:c.user?{id:c.user.id,username:c.user.username??null}:null,resolved:c.resolved??false});
    }
    if(r.comments.length<25) return all;
    const last=r.comments.at(-1); query='?start='+encodeURIComponent(last.date)+'&start_id='+encodeURIComponent(last.id);
  }
  fail('comment_page_budget_exhausted');
}
async function readComments(api,id) {
  if(!READ_TASKS.has(id)) fail('task_not_allowlisted');
  const comments=await commentPages(api,'/api/v2/task/'+id+'/comment'); const replies={};
  for(const c of comments) {
    if(!Number.isSafeInteger(c.reply_count)||c.reply_count<0) fail('reply_count_unverified');
    if(c.reply_count) {
      replies[c.id]=await commentPages(api,'/api/v2/comment/'+c.id+'/reply');
      if(replies[c.id].length!==c.reply_count) fail('thread_changed_or_incomplete');
    }
  }
  return {task_id:id,complete:true,comments,replies,sha256:await digest(JSON.stringify({comments,replies}))};
}
async function registry(api) {
  const all=[],seen=new Set();
  for(let page=0;page<10;page++) {
    const r=await api.call('/api/v2/list/'+PORTFOLIO+'/task?include_timl=true&include_closed=true&subtasks=false&page='+page);
    if(!Array.isArray(r?.tasks)) fail('registry_incomplete');
    for(const task of r.tasks) {
      if(!task?.id||seen.has(String(task.id))) fail('registry_pagination_conflict'); seen.add(String(task.id));
      all.push({id:String(task.id),name:task.name,status:task.status,archived:task.archived===true});
    }
    if(r.tasks.length<100) return {list_id:PORTFOLIO,complete:true,tasks:all};
  }
  fail('registry_page_budget_exhausted');
}
function authority(id,task,history,entries) {
  const p=SUPERVISED_READ_PROJECTS[id];
  const comment=p.authority?history.comments.find(c=>c.id===p.authority):null;
  const marker='AUTHORITY_GRANTED '+p.code;
  // For the newer records the explicit authority marker may follow NEXT ACTION.
  // Match only the pinned receipt ID and a complete marker line, never an arbitrary comment.
  const markerLine=line=>line===marker||line.startsWith(marker+' —');
  const lines=comment?.comment_text.split(/\r?\n/)??[];
  const present=p.authority?!!comment&&(PROJECTS[id]?markerLine(lines[0]):lines.some(markerLine)):null;
  const member=entries.tasks.find(t=>t.id===id);
  const status=typeof member?.status==='string'?member.status:member?.status?.status;
  const all=[...history.comments,...Object.values(history.replies).flat()];
  const revoked=all.some(c=>new RegExp('^AUTHORITY_(?:REVOKED|PAUSED) '+p.code+'(?:\\b|$)','m').test(c.comment_text));
  const taskStatus=typeof task.status==='string'?task.status:task.status?.status;
  const paused=task.archived||member?.archived||[status,taskStatus].some(v=>/^(paused|complete|completed|closed)$/i.test(v??''));
  return {comment_id:p.authority,present,registry_present:!!member,paused_or_closed:!!paused,explicit_revocation_marker:revoked,
    admitted:present===true&&!!member&&!paused&&!revoked,report_write_allowlisted:!!PROJECTS[id],
    limitation:p.authority?'Read all returned comments for free-text Phil revocation/Paused instructions. Structural admission never grants new business actions.':'Exact original authority receipt ID not yet pinned; read full current mandate/history and verify manually. No structural admission or report write.'};
}
async function target(api,ref) {
  keys(ref,['kind','task_id'],['kind']);
  if(ref.kind==='task') { if(!PROJECTS[ref.task_id]) fail('report_task_not_allowlisted'); const t=await readTask(api,ref.task_id);return {text:t.description,sha256:t.sha256,content_truncated_marker:t.description_truncated_marker,path:'/api/v2/task/'+ref.task_id,bodyKey:'markdown_description'}; }
  if(ref.task_id!==undefined) fail('invalid_target');
  if(ref.kind==='panel') {const r=await api.call(PANEL+'?content_format=text%2Fmd');if(r?.id&&r.id!=='8cq1kxu-436')fail('panel_identity_mismatch');if(typeof r?.content!=='string')fail('panel_content_unavailable');return {text:r.content,sha256:await digest(r.content),content_truncated_marker:hasTruncatedMarker(r.content),path:PANEL,bodyKey:'content'};}
  if(ref.kind==='portfolio') {const r=await api.call('/api/v2/list/'+PORTFOLIO);if(String(r?.id)!==PORTFOLIO||typeof r?.content!=='string')fail('list_identity_mismatch');return {text:r.content,sha256:await digest(r.content),content_truncated_marker:hasTruncatedMarker(r.content),path:'/api/v2/list/'+PORTFOLIO,bodyKey:'content'};}
  fail('invalid_target');
}
function reportBoundary(before,ref) {
  // Exact fragments in current summaries only. The original audit/evidence tail
  // is never replaceable by this reporting capability.
  const boundaries=ref.kind==='panel'?['## Earlier control panel snapshot','## Authority and configuration audit']:ref.kind==='portfolio'?['PREVIOUS CHECKS / AUDIT — retained:']:['## Authority and finish line','## Acceptance and authority','## Commissioning acceptance and authority'];
  const boundary=boundaries.map(b=>before.indexOf(b)).filter(i=>i>=0).sort((a,b)=>a-b)[0];
  if(boundary===undefined) fail('report_boundary_unavailable');
  return boundary;
}
async function readbackDigest(value,ref) {
  const boundary=reportBoundary(value,ref);
  // Only a single escaped underscore BETWEEN ASCII letters/digits is equivalent:
  // CommonMark treats these intraword underscores literally. Never normalise
  // emphasis, links, code, whitespace, double backslashes or the protected tail.
  let fence=null;
  const prefix=value.slice(0,boundary).split('\n').map(line=>{
    const marker=/^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if(marker) {
      if(!fence)fence=marker;
      else if(marker[0]===fence[0]&&marker.length>=fence.length&&/^ {0,3}(?:`+|~+)\s*$/.test(line))fence=null;
      return line;
    }
    // Conservatively leave entire code/link/HTML/URL-bearing lines exact.
    if(fence||/^(?: {4}|\t)/.test(line)||/[`\[\]<>]/.test(line)||/(?:https?:\/\/|www\.)/i.test(line))return line;
    return line.replace(/(?<=[A-Za-z0-9])\\_(?=[A-Za-z0-9])/g,'_');
  }).join('\n');
  return digest(prefix+value.slice(boundary));
}
async function reportMatches(readback,plan) {
  // A matching hash of truncated bytes is not independent verification of
  // the complete record, including reservations prepared before this guard.
  if(hasTruncatedMarker(readback.text))return false;
  if(readback.sha256===plan.after_sha256) return true;
  // Old plans did not retain this fingerprint; fail closed for those reservations.
  return !!plan.after_readback_sha256 &&
    await readbackDigest(readback.text,plan.resource)===plan.after_readback_sha256;
}
export function patched(before,ref,edits) {
  // Do not replace any original description, list or control page from a
  // partial/truncated source, even when its hash and patch fragments match.
  if(hasTruncatedMarker(before))fail('report_source_truncated');
  if(!Array.isArray(edits)||!edits.length||edits.length>8) fail('invalid_patch');
  const boundary=reportBoundary(before,ref);
  let prefix=before.slice(0,boundary);const tail=before.slice(boundary);
  for(const edit of edits) {
    keys(edit,['find','replace'],['find','replace']);text(edit.find,10000);text(edit.replace,16000);
    const at=prefix.indexOf(edit.find);if(at<0||prefix.indexOf(edit.find,at+1)>=0)fail('patch_fragment_not_unique');
    prefix=prefix.slice(0,at)+edit.replace+prefix.slice(at+edit.find.length);
  }
  return prefix+tail;
}
const requestId=id=>{if(typeof id!=='string'||!/^[A-Za-z0-9_-]{8,100}$/.test(id))fail('invalid_request_id');return id;};
async function admittedForReport(api,id) {
  const t=await readTask(api,id),h=await readComments(api,id),r=await registry(api);
  if(!authority(id,t,h,r).admitted) fail('current_project_authority_unverified');
  return h;
}
export async function executeClickUp(input,env,sql,fetcher=fetch,clock=Date.now) {
  const api=makeApi(env,sql,fetcher,clock,input?.action==="snapshot_segment"?45:Infinity); const checkedAt=new Date(clock()).toISOString();
  try {
    if(encoder.encode(JSON.stringify(input)).length>180000)fail('request_too_large');
    keys(input,['action','scope','include_related','task_id','resource','expected_sha256','edits','plan_sha256','request_id','confirmation','comment_text','segment','snapshot_id','registry','registry_sha256'],['action']);
    let result;
    if(input.action==='snapshot_segment') {
      // Private RPC only: public tool action schema never accepts this operation.
      const base=['action','segment','snapshot_id'];
      if(!['core','staff','extended','related'].includes(input.segment))fail('invalid_snapshot_segment');
      const withRegistry=input.segment==='staff'||input.segment==='extended';
      keys(input,withRegistry?[...base,'registry','registry_sha256']:base,withRegistry?[...base,'registry','registry_sha256']:base);
      if(typeof input.snapshot_id!=='string'||!/^[a-f0-9-]{36}$/.test(input.snapshot_id))fail('invalid_snapshot_id');
      const meta={segment:input.segment,snapshot_id:input.snapshot_id,scope:'portfolio',segment_complete:true,complete:false,read_only:true,write_performed:false};
      if(input.segment==='core') {
        const hbTask=await readTask(api,'14ym01uz1g4'),hb=await readComments(api,hbTask.id),entries=await registry(api);
        const projects=[];
        for(const id of Object.keys(PROJECTS)){const task=await readTask(api,id),history=await readComments(api,id);projects.push({task,...history,authority:authority(id,task,history,entries)});}
        const uncovered=entries.tasks.filter(t=>!Object.hasOwn(SUPERVISED_READ_PROJECTS,t.id)&&!t.archived&&!/^(paused|complete|completed|closed)$/i.test(typeof t.status==='string'?t.status:t.status?.status??'')).map(t=>t.id);
        result={...meta,heartbeat:{task:hbTask,...hb},registry:entries,registry_sha256:await digest(JSON.stringify(entries)),
          panel:await target(api,{kind:'panel'}),portfolio:await target(api,{kind:'portfolio'}),projects,
          coverage:{read_allowlisted:Object.keys(SUPERVISED_READ_PROJECTS),uncovered_active_registry_ids:uncovered,all_active_registry_covered:uncovered.length===0}};
      } else if(withRegistry) {
        const entries=input.registry;
        if(!object(entries)||entries.list_id!==PORTFOLIO||entries.complete!==true||!Array.isArray(entries.tasks)||
          entries.tasks.some(t=>!object(t)||typeof t.id!=='string')||new Set(entries.tasks.map(t=>t.id)).size!==entries.tasks.length||
          await digest(JSON.stringify(entries))!==input.registry_sha256)fail('snapshot_registry_unverified');
        const projects=[];
        const ids=input.segment==='staff'?['14ym01v2a7x']:Object.keys(READ_ONLY_PROJECTS).filter(id=>id!=='14ym01v2a7x');
        for(const id of ids){const task=await readTask(api,id),history=await readComments(api,id);projects.push({task,...history,authority:authority(id,task,history,entries)});}
        result={...meta,registry_sha256:input.registry_sha256,projects};
      } else {
        const related=[];
        for(const id of ['14ym01v0mg7','14ym01uz18n','14ym01uz18q','14ym01ukupm'])related.push({task:await readTask(api,id),...await readComments(api,id)});
        result={...meta,related};
      }
    } else if(input.action==='snapshot') {
      keys(input,['action','scope','include_related'],['action','scope']);
      if(!['portfolio','heartbeat'].includes(input.scope)||input.include_related!==undefined&&typeof input.include_related!=='boolean')fail('invalid_snapshot');
      const hbTask=await readTask(api,'14ym01uz1g4');const hb=await readComments(api,hbTask.id);
      result={scope:input.scope,heartbeat:{task:hbTask,...hb}};
      if(input.scope==='portfolio') {
        const entries=await registry(api);const projects=[];
        for(const id of Object.keys(SUPERVISED_READ_PROJECTS)) {const task=await readTask(api,id),history=await readComments(api,id);projects.push({task,...history,authority:authority(id,task,history,entries)});}
        const uncovered=entries.tasks.filter(t=>!Object.hasOwn(SUPERVISED_READ_PROJECTS,t.id)&&!t.archived&&!/^(paused|complete|completed|closed)$/i.test(typeof t.status==='string'?t.status:t.status?.status??'')).map(t=>t.id);
        const coverage={read_allowlisted:Object.keys(SUPERVISED_READ_PROJECTS),uncovered_active_registry_ids:uncovered,all_active_registry_covered:uncovered.length===0};
        result={...result,registry:entries,panel:await target(api,{kind:'panel'}),portfolio:await target(api,{kind:'portfolio'}),projects,coverage};
        if(input.include_related) {result.related=[];for(const id of ['14ym01v0mg7','14ym01uz18n','14ym01uz18q','14ym01ukupm'])result.related.push({task:await readTask(api,id),...await readComments(api,id)});}
      }
      result={...result,complete:result.coverage?.all_active_registry_covered??true,read_only:true,write_performed:false};
    } else if(input.action==='task') {
      keys(input,['action','task_id'],['action','task_id']);result={task:await readTask(api,input.task_id),...await readComments(api,input.task_id),read_only:true,write_performed:false};
    } else if(input.action==='read_report') {
      keys(input,['action','resource'],['action','resource']);
      result={resource:input.resource,...await target(api,input.resource),read_only:true,write_performed:false,
        evidence_scope:'report_content_only',authority_verified:false};
    } else if(input.action==='preview_report') {
      keys(input,['action','resource','expected_sha256','edits'],['action','resource','expected_sha256','edits']);
      const t=await target(api,input.resource);if(t.sha256!==input.expected_sha256)fail('report_source_changed');
      const after=patched(t.text,input.resource,input.edits);
      const plan={resource:input.resource,before_sha256:t.sha256,after_sha256:await digest(after),after_readback_sha256:await readbackDigest(after,input.resource),edits:input.edits};
      const hash=await digest(JSON.stringify(plan));sql.exec('INSERT INTO clickup_access_plans VALUES (?,?,?) ON CONFLICT(id) DO NOTHING',hash,JSON.stringify(plan),clock());
      result={state:'preview',plan_sha256:hash,...plan,changed:after!==t.text,write_performed:false};
    } else if(input.action==='apply_report') {
      keys(input,['action','plan_sha256','request_id','confirmation'],['action','plan_sha256','request_id','confirmation']);
      if(input.confirmation!==CONFIRM)fail('confirmation_required');requestId(input.request_id);
      const stored=[...sql.exec('SELECT * FROM clickup_access_plans WHERE id=?',String(input.plan_sha256))][0];
      if(!stored)fail('report_plan_expired_or_missing');
      const plan=JSON.parse(stored.payload),hash=await digest(JSON.stringify(plan));if(hash!==input.plan_sha256)fail('report_plan_conflict');
      const old=[...sql.exec('SELECT * FROM clickup_access_writes WHERE id=?',input.request_id)][0];
      if(old&&old.digest!==hash)fail('request_id_conflict');
      if(old?.result) return {schema:1,source:'clickup_standard_api',...JSON.parse(old.result),write_performed:false,reused:true,checkedAt,api_requests:api.requests};
      // Expiry forbids a new PUT, but cannot prevent read-only reconciliation of
      // an already reserved write whose acknowledgement was lost.
      if(!old&&clock()-stored.created>3600000)fail('report_plan_expired_or_missing');
      if(plan.resource.kind==='task')await admittedForReport(api,plan.resource.task_id);
      const t=await target(api,plan.resource);
      if(old) {if(!await reportMatches(t,plan))fail('uncertain_report_requires_reconciliation');}
      else {
        if(t.sha256!==plan.before_sha256)fail('report_source_changed');
        const after=patched(t.text,plan.resource,plan.edits);if(await digest(after)!==plan.after_sha256)fail('report_plan_conflict');
        if(after===t.text)return {schema:1,state:'unchanged',checkedAt,write_performed:false,api_requests:api.requests};
        // Reserve capacity for both the PUT and its independent readback BEFORE
        // reserving the write. If the remaining rolling budget cannot cover both,
        // no durable write reservation or mutation has occurred.
        try {api.reserveReportPair();}
        catch(error) {
          if(!(error instanceof AccessError))throw error;
          return {schema:1,source:'clickup_standard_api',state:'blocked',complete:false,checkedAt,owner:'ChatGPT Work',
            condition:error.condition,retry_after_seconds:error.retryAfter,api_requests:api.requests,write_performed:false,
            next:'Wait for the reported cooldown and recheck the current report source before any new write.'};
        }
        // Reserve BEFORE PUT. An unknown acknowledgement is only reconciled by GET.
        sql.exec('INSERT INTO clickup_access_writes VALUES (?,?,?,NULL)',input.request_id,hash,JSON.stringify(plan));
        await api.call(t.path,'PUT',{[t.bodyKey]:after,...(plan.resource.kind==='panel'?{content_format:'text/md',content_edit_mode:'replace'}:{})},{acknowledgementOnly:true});
      }
      const readback=old?t:await target(api,plan.resource);if(!await reportMatches(readback,plan))fail('report_readback_unverified');
      result={state:'verified',resource:plan.resource,sha256:readback.sha256,expected_sha256:plan.after_sha256,
        readback_equivalence:readback.sha256===plan.after_sha256?'exact':'literal_inword_underscore_escaping_v1',
        write_performed:!old,reconciled:!!old,verified:true,request_id:input.request_id};
      sql.exec('UPDATE clickup_access_writes SET result=? WHERE id=?',JSON.stringify(result),input.request_id);
    } else if(input.action==='evidence') {
      keys(input,['action','task_id','request_id','confirmation','comment_text'],['action','task_id','request_id','confirmation','comment_text']);
      if(!PROJECTS[input.task_id])fail('report_task_not_allowlisted');if(input.confirmation!==CONFIRM)fail('confirmation_required');requestId(input.request_id);text(input.comment_text,24000);
      const body='COORDINATOR EVIDENCE '+input.request_id+'\n'+input.comment_text;
      const hash=await digest(input.task_id+'\n'+body);const old=[...sql.exec('SELECT * FROM clickup_access_writes WHERE id=?',input.request_id)][0];
      if(old&&old.digest!==hash)fail('request_id_conflict');
      if(old?.result)return {schema:1,source:'clickup_standard_api',...JSON.parse(old.result),write_performed:false,reused:true,checkedAt,api_requests:api.requests};
      const history=await admittedForReport(api,input.task_id);
      const existing=history.comments.filter(c=>c.comment_text.split('\n',1)[0]==='COORDINATOR EVIDENCE '+input.request_id);
      if(existing.length>1||existing.some(c=>c.comment_text!==body))fail('evidence_conflict');
      if(!existing.length) {
        if(old)fail('uncertain_comment_requires_reconciliation');
        sql.exec('INSERT INTO clickup_access_writes VALUES (?,?,?,NULL)',input.request_id,hash,JSON.stringify({task_id:input.task_id,body}));
        await api.call('/api/v2/task/'+input.task_id+'/comment','POST',{comment_text:body,notify_all:false},{acknowledgementOnly:true});
      }
      const rb=(await readComments(api,input.task_id)).comments.filter(c=>c.comment_text===body);
      if(rb.length!==1)fail('comment_readback_unverified');
      result={state:'verified',task_id:input.task_id,comment_id:rb[0].id,url:'https://app.clickup.com/t/'+input.task_id+'?comment='+rb[0].id,verified:true,write_performed:!existing.length};
      if(!old&&existing.length)sql.exec('INSERT INTO clickup_access_writes VALUES (?,?,?,NULL)',input.request_id,hash,JSON.stringify({task_id:input.task_id,body}));
      sql.exec('UPDATE clickup_access_writes SET result=? WHERE id=?',JSON.stringify(result),input.request_id);
    } else fail('unsupported_action');
    return {schema:1,source:'clickup_standard_api',checkedAt,completedAt:new Date(clock()).toISOString(),sourceDate:api.sourceDate,timeZone:'Australia/Sydney',...result,api_requests:api.requests};
  } catch(error) {
    return {schema:1,source:'clickup_standard_api',state:'blocked',complete:false,checkedAt,owner:'ChatGPT Work',
      condition:error instanceof AccessError?error.condition:'access_unverified',retry_after_seconds:error instanceof AccessError?error.retryAfter:0,api_requests:api.requests,
      write_performed:'unknown_if_reserved',next:'Reconcile current source/authority and any reserved write before retry. Never replay an uncertain POST or PUT.'};
  }
}
