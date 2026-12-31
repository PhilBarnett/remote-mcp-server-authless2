import assert from 'node:assert/strict';
import { build } from 'esbuild';
import * as miniflare from 'miniflare';
const bundle=await build({stdin:{contents:`import {createCommentReader,readMetaComments} from './src/tools/meta-comments';
export default {async fetch(request) {
 const config={adAccountId:'act_99',apiVersion:'v25.0',accessToken:'mock-token'};
 try { const get=createCommentReader(()=>config); return Response.json(await readMetaComments(get,config,{action:'inventory',limit:25,after:new URL(request.url).searchParams.get('after')??undefined})); }
 catch(error){return Response.json({error:error.message});}
}};`,resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'});
const options={workers:[{name:'test',modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-07-02',outboundService:'mock'},
{name:'mock',modules:true,compatibilityDate:'2026-07-02',script:`export default {async fetch(request){
 const u=new URL(request.url); if(u.origin!=='https://graph.facebook.com'||request.method!=='GET'||request.headers.get('Authorization')!=='Bearer mock-token')throw Error('Unexpected request');
 if(u.searchParams.get('after')==='redirect')return Response.redirect('https://credential-sink.invalid/',302);
 if(u.searchParams.get('after')==='error')return Response.json({error:{code:190,message:'mock-token'}},{status:400});
 return Response.json({data:[{id:'10',name:'Our Page'}],paging:{next:'https://graph.facebook.com/?access_token=mock-token',cursors:{after:'next'}}});
}};`} ]};
const mf=new miniflare.Miniflare(miniflare.convertV4MiniflareOptions?miniflare.convertV4MiniflareOptions(options):options);
try {
 const ok=await(await mf.dispatchFetch('http://test.local/')).json();assert.equal(ok.data[0].id,'10');assert.equal(ok.next_after,'next');assert.equal(ok.writes_performed,false);assert.ok(!JSON.stringify(ok).includes('mock-token'));
 const blocked=await(await mf.dispatchFetch('http://test.local/?after=redirect')).json();assert.match(blocked.error,/redirect was blocked/);
 const error=await(await mf.dispatchFetch('http://test.local/?after=error')).json();assert.match(error.error,/code 190/);assert.ok(!error.error.includes('mock-token'));
 console.log('PASS workerd: bounded read using existing bearer token, safe cursor projection, blocked redirects and sanitised API errors.');
}finally{await mf.dispose();}


// Exercise the actual publisher in the deployed July compatibility runtime,
// including native fetch construction and redirect isolation, not a Node mock.
const publisherBundle=await build({stdin:{contents:`
import {runFacebookPricingReply} from './src/tools/facebook-pricing-reply';
export default {async fetch(request) {
 const query=new URL(request.url);
 if(query.pathname==='/legacy') {
  try {await fetch('https://graph.facebook.com/legacy',{method:'POST',redirect:'error'});return Response.json({rejected:false});}
  catch(error){return Response.json({rejected:true,kind:error.name});}
 }
 let reserved=false,saved=null;
 const ledger={async reserve(){if(reserved)return false;reserved=true;return true;},async save(id){saved=id;}};
 const scenario=query.searchParams.get('scenario')??'ok';
 const transport=(url,options)=>{const target=new URL(url);target.searchParams.set('scenario',scenario);return fetch(target.toString(),options);};
 const result=await runFacebookPricingReply({action:'publish',page_id:'495035137016242',post_id:'1732342868000642',comment_id:'122200693178604315_1111111111111111'},
 {adAccountId:'act_99',apiVersion:'v25.0',accessToken:'mock-token'},'mock-token',ledger,transport);
 return Response.json({...result,reserved,saved});
}};
`,resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'});
const publisherOptions={workers:[
 {name:'publisher',modules:true,script:publisherBundle.outputFiles[0].text,compatibilityDate:'2026-07-02',outboundService:'publisher-mock'},
 {name:'publisher-mock',modules:true,compatibilityDate:'2026-07-02',script:`
 let postCount=0,sinkCount=0,legacyCount=0,lastMessage='',created;
 const page='495035137016242',post='1732342868000642',comment='122200693178604315_1111111111111111',reply='122200693178604315_2222222222222222';
 export default {async fetch(request){
  const u=new URL(request.url),path=u.pathname.replace('/v25.0/','');
  if(u.hostname==='mock.local')return Response.json({postCount,sinkCount,legacyCount});
  if(u.hostname==='credential-sink.invalid'){sinkCount++;return new Response('sink');}
  if(u.pathname==='/legacy'){legacyCount++;return new Response('unexpected legacy network');}
  if(u.origin!=='https://graph.facebook.com')throw Error('Unexpected origin');
  created??=new Date(Date.now()-1000).toISOString();
  if(request.method==='POST'){
   postCount++;
   if(request.headers.get('Authorization')!=='Bearer page-token')throw Error('Bad Page credential');
   if(path!==comment+'/comments')throw Error('Wrong reply parent');
   lastMessage=new URLSearchParams(await request.text()).get('message');
   if(u.searchParams.get('scenario')==='redirect')return Response.redirect('https://credential-sink.invalid/',307);
   return Response.json({id:reply});
  }
  if(path==='me/permissions')return Response.json({data:[{permission:'pages_manage_engagement',status:'granted'}]});
  if(path===page)return Response.json({id:page,access_token:'page-token'});
  if(path===post)return Response.json({id:post,from:{id:page},permalink_url:'https://www.facebook.com/reel/'+post+'/',description:'Straight Drop Outdoor Blinds'});
  const root={id:comment,from:null,message:'how much for 2mx2m?',created_time:created,comment_count:0,can_comment:true};
  if(path===post+'/comments')return Response.json({data:[root]});
  if(path===comment)return Response.json(root);
  if(path===comment+'/comments')return Response.json({data:[]});
  if(path===reply)return Response.json({id:reply,parent:{id:comment},from:{id:page},message:lastMessage});
  throw Error('Unexpected request');
 }};
 `}
]};
const publisherMf=new miniflare.Miniflare(miniflare.convertV4MiniflareOptions?miniflare.convertV4MiniflareOptions(publisherOptions):publisherOptions);
try {
 const legacy=await(await publisherMf.dispatchFetch('http://publisher.local/legacy')).json();
 assert.equal(legacy.rejected,true);
 const mock=await publisherMf.getWorker('publisher-mock');
 let stats=await(await mock.fetch('http://mock.local/stats')).json();
 assert.equal(stats.legacyCount,0,'unsupported legacy redirect mode must reject before network');
 const published=await(await publisherMf.dispatchFetch('http://publisher.local/publish')).json();
 assert.equal(published.outcome,'published');
 assert.equal(published.author_identity,'unavailable');
 assert.equal(published.saved,'122200693178604315_2222222222222222');
 const redirect=await(await publisherMf.dispatchFetch('http://publisher.local/publish?scenario=redirect')).json();
 assert.equal(redirect.outcome,'unconfirmed');
 assert.equal(redirect.failure_stage,'redirect_response');
 assert.equal(redirect.http_status,307);
 stats=await(await mock.fetch('http://mock.local/stats')).json();
 assert.equal(stats.postCount,2,'exactly one POST for each independent fixture');
 assert.equal(stats.sinkCount,0,'Page credentials must never reach a redirect target');
 console.log('PASS workerd publisher: legacy mode rejects before I/O; manual send/readback succeeds and credential redirects are never followed.');
}finally{await publisherMf.dispose();}
