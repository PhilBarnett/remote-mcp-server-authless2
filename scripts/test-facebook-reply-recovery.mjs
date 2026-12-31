import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {build} from 'esbuild';
import * as miniflare from 'miniflare';

const helperBundle=await build({entryPoints:['src/tools/facebook-reply-recovery.ts'],bundle:true,write:false,format:'esm',platform:'node'});
const {isApprovedFacebookReplyRecovery:allowed}=await import('data:text/javascript;base64,'+Buffer.from(helperBundle.outputFiles[0].text).toString('base64'));
const input={action:'publish',page_id:'495035137016242',post_id:'495035137016242_122200218308604315',comment_id:'122200218308604315_1601196775364557'};
const now=Date.parse('2026-12-31T03:00:00Z');
assert.equal(allowed(input,now),true);
for(const change of [{action:'preview'},{page_id:'1383784325241628'},{post_id:'1614806170345824'},{comment_id:'122200218308604315_1356312893291648'}])assert.equal(allowed({...input,...change},now),false);
assert.equal(allowed(input,Date.parse('2027-01-03T00:00:00Z')),false);
assert.equal(allowed(input,Date.parse('2026-12-30T00:00:00Z')),false);

const source=readFileSync('src/index.ts','utf8');
const start=source.indexOf('export class FacebookReplyLedger extends DurableObject');
const end=source.indexOf('\nconst handler = createMcpHandler',start);
assert.ok(start>=0 && end>start,'production ledger source must be found');
const ledgerSource=source.slice(start,end);
const bundle=await build({stdin:{contents:`import {DurableObject} from 'cloudflare:workers';
${ledgerSource}
export default {async fetch(request,env){
 const url=new URL(request.url);
 const stub=env.LEDGER.getByName(url.searchParams.get('key')??'normal');
 if(url.pathname==='/save'){await stub.save('999');return Response.json({saved:true});}
 return Response.json({reserved:await stub.reserve(url.searchParams.get('recover')==='yes')});
}};`,resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:workers']});
const path=mkdtempSync(join(tmpdir(),'fb-recovery-'));
const options={resourcePersistencePath:path,isolatedResourcePersistencePath:path,durableObjectsPersist:path,workers:[{name:'ledger-test',modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-07-02',durableObjects:{LEDGER:{className:'FacebookReplyLedger',useSQLite:true,unsafeUniqueKey:'facebook-reply-ledger-recovery-test'}}}]};
const create=()=>new miniflare.Miniflare(miniflare.convertV4MiniflareOptions?miniflare.convertV4MiniflareOptions(options):options);
let mf=create();
const reserve=async(key,recover=false)=>(await(await mf.dispatchFetch('http://ledger.local/reserve?key='+key+(recover?'&recover=yes':''))).json()).reserved;
try {
 assert.equal(await reserve('pending'),true);
 assert.equal(await reserve('pending'),false,'ordinary retries remain blocked');
 assert.equal(await reserve('pending',true),true,'approved recovery gets one separate reservation');
 assert.equal(await reserve('pending',true),false);
 assert.equal(await reserve('pending'),false,'original reservation was not cleared');
 assert.equal(await reserve('saved'),true);
 await mf.dispatchFetch('http://ledger.local/save?key=saved');
 assert.equal(await reserve('saved',true),false,'a known reply can never be recovered');
 assert.equal(await reserve('race'),true);
 const concurrent=await Promise.all(Array.from({length:20},()=>reserve('race',true)));
 assert.equal(concurrent.filter(Boolean).length,1,'only one concurrent recovery may win');
 await mf.dispose();
 mf=create();
 assert.equal(await reserve('pending',true),false,'recovery stays consumed after restart');
 assert.equal(await reserve('saved',true),false);
 assert.equal(await reserve('race',true),false);
 console.log('PASS workerd SQLite: exact owner-approved recovery scope, atomic single use, saved replies protected, original reservation retained and restart persistence.');
} finally {await mf.dispose();rmSync(path,{recursive:true,force:true});}
