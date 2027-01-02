// Local candidate: private RPC segmentation, one public logical snapshot.
// No persistence across calls; no use of cached authority. No public action changes.
const CORE=['14ym01uvycx','14ym01ujz0n','14ym01uz18p'];
const STAFF=['14ym01v2a7x'];
const EXT=['14ym01ure5x','14ym01ukufq','14ym01uedtu','14ym01urjt9'];
const RELATED=['14ym01v0mg7','14ym01uz18n','14ym01uz18q','14ym01ukupm'];
const ALL=[...CORE,...STAFF,...EXT];
const ages=120000;
const HOMES={'14ym01uvycx':'1300310000013302','14ym01ujz0n':'1300310000004493','14ym01uz18p':'1300310000007606','14ym01v2a7x':'1300310000015173','14ym01ure5x':'1300310000010584','14ym01ukufq':'1300310000008241','14ym01uedtu':'1300310000003740','14ym01urjt9':'1300310000010612'};
const RECEIPTS={'14ym01uvycx':'1300310000738590','14ym01ujz0n':'1300310000741656','14ym01uz18p':'1300310000749895','14ym01v2a7x':'1300310000815229','14ym01ure5x':'1300310000842805','14ym01ukufq':'1300310000842875','14ym01uedtu':'1300310000843026','14ym01urjt9':'1300310000843032'};
const hashText=async value=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))].map(x=>x.toString(16).padStart(2,'0')).join('');
const digest=value=>hashText(JSON.stringify(value));
const uniqueIds=(rows,ids)=>Array.isArray(rows)&&rows.length===ids.length&&new Set(rows.map(r=>r?.task?.id)).size===ids.length&&ids.every(id=>rows.some(r=>r?.task?.id===id&&r?.complete===true&&Array.isArray(r.comments)&&r.replies&&typeof r.sha256==='string'));
const readableHistory=r=>r?.complete===true&&Array.isArray(r.comments)&&r.replies&&typeof r.sha256==='string';
const report=async r=>typeof r?.text==='string'&&await hashText(r.text)===r.sha256;
async function intactHistory(p){
  if(!readableHistory(p)||p.task?.id!==p.task_id||typeof p.task?.description!=='string'||await hashText(p.task.description)!==p.task.sha256||
    (HOMES[p.task.id]&&p.task.home_list_id!==HOMES[p.task.id])||await digest({comments:p.comments,replies:p.replies})!==p.sha256)return false;
  const keys=Object.keys(p.replies);
  const comments=p.comments;
  if(new Set(comments.map(c=>c.id)).size!==comments.length||keys.some(k=>!comments.some(c=>c.id===k&&c.reply_count>0)))return false;
  return comments.every(c=>typeof c.id==='string'&&typeof c.comment_text==='string'&&Number.isSafeInteger(c.reply_count)&&c.reply_count>=0&&
    (c.reply_count===0?!Object.hasOwn(p.replies,c.id):Array.isArray(p.replies[c.id])&&p.replies[c.id].length===c.reply_count&&
      new Set(p.replies[c.id].map(r=>r.id)).size===c.reply_count));
}
export async function composePortfolioSnapshot(service,includeRelated=false,clock=Date.now,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))) {
  const snapshot_id=crypto.randomUUID(),started=clock();
  let api_requests=0;
  const activeSegments=[];
  // Current shape permits bounded pacing without increasing the shared 60/minute cap.
  // Use conservative measured ceilings for the three segments; an unexpected increase
  // still fails closed at the private request or rolling budget, never retries a partial read.
  const plannedCeiling={core:25,staff:39,extended:25,related:45};
  async function makeRoom(segment){
    const live=()=>activeSegments.filter(s=>clock()-s.end<60001);
    while(live().reduce((n,s)=>n+s.requests,0)+plannedCeiling[segment]>60){
      const earliest=live()[0];
      if(!earliest)return false;
      const ms=earliest.end+60001-clock();
      if(clock()+ms-started>=ages||ms<=0)return false;
      const before=clock();await wait(ms);
      if(clock()<before+ms)return false;
    }
    return clock()-started<ages;
  }
  const blocked=(condition,retry_after_seconds=0)=>({schema:1,source:'clickup_standard_api',state:'blocked',complete:false,checkedAt:new Date(started).toISOString(),owner:'ChatGPT Work',condition,retry_after_seconds,api_requests,write_performed:false,next:'Resolve the current snapshot read failure; do not use incomplete authority or retry reserved writes.'});
  const call=async(segment,extra={})=>{
    if(!await makeRoom(segment))return {failure:blocked('snapshot_pacing_window_unavailable')};
    const response=await service.execute({action:'snapshot_segment',segment,snapshot_id,...extra});
    if(Number.isSafeInteger(response?.api_requests)&&response.api_requests>=0)api_requests+=response.api_requests;
    if(response?.state==='blocked')return {failure:blocked(response.condition,response.retry_after_seconds??0)};
    const check=Date.parse(response?.checkedAt),end=Date.parse(response?.completedAt);
    if(response?.source!=='clickup_standard_api'||response?.schema!==1||response?.scope!=='portfolio'||response?.segment!==segment||
      response?.snapshot_id!==snapshot_id||response?.complete!==false||response?.segment_complete!==true||response?.read_only!==true||
      response?.write_performed!==false||!Number.isSafeInteger(response?.api_requests)||response.api_requests<1||response.api_requests>45||
      !Number.isFinite(check)||!Number.isFinite(end)||check<started-5000||end<check||end>clock()+5000||clock()-started>ages)
      return {failure:blocked('snapshot_segment_unverified')};
    activeSegments.push({end,requests:response.api_requests});
    return {response};
  };
  try {
    let got=await call('core');if(got.failure)return got.failure;
    const core=got.response,reg=core.registry;
    if(!uniqueIds(core.projects,CORE)||!readableHistory(core.heartbeat)||core.heartbeat.task?.id!=='14ym01uz1g4'||
      !await report(core.panel)||!await report(core.portfolio)||!await intactHistory(core.heartbeat)||reg?.list_id!=='1300310000015173'||reg.complete!==true||!Array.isArray(reg.tasks)||
      new Set(reg.tasks.map(t=>t?.id)).size!==reg.tasks.length||await digest(reg)!==core.registry_sha256||
      !Array.isArray(core.coverage?.read_allowlisted)||core.coverage.read_allowlisted.length!==ALL.length||
      !ALL.every(id=>core.coverage.read_allowlisted.includes(id))||!Array.isArray(core.coverage.uncovered_active_registry_ids))
      return blocked('snapshot_core_unverified');
    got=await call('staff',{registry:reg,registry_sha256:core.registry_sha256});if(got.failure)return got.failure;
    const staff=got.response;
    if(!uniqueIds(staff.projects,STAFF)||staff.registry_sha256!==core.registry_sha256)return blocked('snapshot_staff_unverified');
    got=await call('extended',{registry:reg,registry_sha256:core.registry_sha256});if(got.failure)return got.failure;
    const extended=got.response;
    if(!uniqueIds(extended.projects,EXT)||extended.registry_sha256!==core.registry_sha256)return blocked('snapshot_extended_unverified');
    const projects=[...core.projects,...staff.projects,...extended.projects];
    if(!uniqueIds(projects,ALL)||projects.some(p=>!p.authority||typeof p.authority.admitted!=='boolean'||
      p.authority.report_write_allowlisted!==CORE.includes(p.task.id)||p.authority.comment_id!==RECEIPTS[p.task.id])||
      !(await Promise.all(projects.map(intactHistory))).every(Boolean))return blocked('snapshot_authority_shape_unverified');
    let related;
    if(includeRelated){got=await call('related');if(got.failure)return got.failure;related=got.response.related;
      if(!uniqueIds(related,RELATED)||!(await Promise.all(related.map(intactHistory))).every(Boolean))return blocked('snapshot_related_unverified');}
    const uncovered=reg.tasks.filter(t=>!ALL.includes(t.id)&&!t.archived&&!/^(paused|complete|completed|closed)$/i.test(typeof t.status==='string'?t.status:t.status?.status??'')).map(t=>t.id);
    if(JSON.stringify(uncovered)!==JSON.stringify(core.coverage.uncovered_active_registry_ids)||
      core.coverage.all_active_registry_covered!==(uncovered.length===0)||clock()-started>ages)return blocked('snapshot_coverage_unverified');
    // Registry, entire current histories and all task IDs retained; no partial snapshot used for any write.
    return {schema:1,source:'clickup_standard_api',scope:'portfolio',checkedAt:core.checkedAt,completedAt:new Date(clock()).toISOString(),
      sourceDate:extended.sourceDate??core.sourceDate,timeZone:'Australia/Sydney',heartbeat:core.heartbeat,registry:reg,panel:core.panel,portfolio:core.portfolio,
      projects,coverage:core.coverage,...(related?{related}:{}),complete:uncovered.length===0,read_only:true,write_performed:false,api_requests,
      snapshot_id,segment_requests:{core:core.api_requests,staff:staff.api_requests,extended:extended.api_requests,...(related?{related:got.response.api_requests}:{})}};
  } catch {return blocked('snapshot_segment_transport_unavailable');}
}
