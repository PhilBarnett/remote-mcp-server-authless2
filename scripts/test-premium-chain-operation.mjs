import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import test from 'node:test';
import { z } from 'zod';

const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
const start = source.indexOf('function proposePremiumChainLookup(');
const end = source.indexOf('\n\n', source.indexOf('\n}', source.indexOf('function createStagingRollerMaintenance()')));
assert.ok(start > 0 && end > start, 'Actual maintenance implementation must be found');
const actual = stripTypeScriptTypes(source.slice(start, end));
const fixture = JSON.parse(readFileSync(new URL('./fixtures/premium-chain-4788.json', import.meta.url), 'utf8'));
const baseline = '4b7f715f051c25a4ce7b7252107fbeb341fbd04aced0bc26fd95343ccf88c5c8';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
assert.equal(hash(fixture), baseline, 'Reviewed whole-state fixture hash');
const input = {action:'preview',resource:'wapf',id:4788,expected_name:'Premium Roller Blinds',expected_sha256:baseline,operation:'premium_chain_lookup_v1'};

function harness({before = fixture, writeMode, readAt} = {}) {
 let state = structuredClone(before), reads = 0;
 const writes = [], requests = [];
 const context = vm.createContext({ z, TextEncoder, structuredClone, Set, JSON,
  sha256Hex: bytes => createHash('sha256').update(bytes).digest('hex'),
  toolResult: data => ({data}), toolError: error => ({error:error.message}),
  productImageWcFetch: async (environment, path) => {
   requests.push({environment,path}); reads++;
   const supplied = readAt?.(reads, state);
   if (supplied instanceof Error) throw supplied;
   const current = supplied ?? state;
   return {json:async () => ({...current.identity,meta_data:[{id:current.identity.meta_id,key:'_wapf_fieldgroup',value:current.value}]})};
  },
  productImageWcWrite: async (environment,path,body) => {
   writes.push({environment,path,body:structuredClone(body)});
   state.value = structuredClone(body.meta_data[0].value);
   if (writeMode === 'unchanged') { state = structuredClone(before); throw new Error('upstream failed'); }
   if (writeMode === 'concurrent') { state.value.layout = 'concurrent'; throw new Error('connection lost'); }
   if (writeMode === 'unconfirmed' && writes.length === 1) throw new Error('connection lost after commit');
  },
 });
 vm.runInContext(actual + '\n;globalThis.maintenance=createStagingRollerMaintenance();globalThis.propose=proposePremiumChainLookup;', context);
 return {schema:context.maintenance.schema,propose:context.propose,
  run: request => context.maintenance.run(context.maintenance.schema.parse(request)),
  writes,requests,get reads(){return reads;},get state(){return state;}};
}

test('preview atomically proposes only one variable and the two exact formulas; never writes', async () => {
 const h = harness(), r = await h.run(input);
 assert.ok(!r.error, r.error); assert.equal(h.writes.length,0); assert.equal(r.data.write_performed,false);
 assert.equal(r.data.environment,'staging'); assert.equal(r.data.browser_verified,false);
 assert.deepEqual(JSON.parse(JSON.stringify(r.data.backup)),fixture);
 const expected = structuredClone(fixture);
 expected.value.variables.push({default:'0',name:'premium_chain_lookup',rules:[
  {type:'field',field:'6b0775be5636a',variable:'lookuptable(rb09_springasssit_50pcgm;6b0775be6e38a;6b0775bed1fb6)',condition:'==',value:'1j108'},
  {type:'field',field:'6b0775be5636a',variable:'lookuptable(rb09_springasssit_50pcgm;6b0775bed8bc9;6b0775be6c066)',condition:'==',value:'70uf6'},
 ]});
 for (const choice of expected.value.fields.find(f=>f.id==='6b0775bea87c8').options.choices) choice.pricing_amount='(22+[var_premium_chain_lookup])*[qty]*[var_linked_multiplier]';
 assert.deepEqual(JSON.parse(JSON.stringify(r.data.proposed)),expected);
 assert.equal(r.data.proposed.value.fields.length,150); assert.equal(r.data.proposed.value.variables.length,16);
 assert.deepEqual(r.data.proposed.value.fields.find(f=>f.id==='6b0775bea556a'),fixture.value.fields.find(f=>f.id==='6b0775bea556a'));
 assert.equal(r.data.plan_sha256,hash({resource:'wapf',before_sha256:baseline,after:expected}));
 assert.deepEqual(h.requests,[{environment:'staging',path:'products/4788'}]);
});

for (const [name, edit] of [
 ['different product', b=>{b.identity.id=4789;}],
 ['different name', b=>{b.identity.name='Everyday Roller Blinds';}],
 ['different metadata identity', b=>{b.identity.meta_id++;}],
 ['changed price', b=>{b.identity.regular_price='66';}],
 ['changed publication', b=>{b.identity.status='draft';}],
 ['changed unrelated WAPF content', b=>{b.value.layout='other';}],
 ['existing variable', b=>{b.value.variables.push({name:'premium_chain_lookup',default:'0',rules:[]});}],
 ['duplicate variable identity', b=>{b.value.variables[1].name=b.value.variables[0].name;}],
 ['duplicate field identity', b=>{b.value.fields[1].id=b.value.fields[0].id;}],
 ['changed source formula', b=>{b.value.fields.find(f=>f.id==='6b0775bea87c8').options.choices[0].pricing_amount='1';}],
 ['changed choice type', b=>{b.value.fields.find(f=>f.id==='6b0775bea87c8').options.choices[0].pricing_type='fixed';}],
 ['changed choice order', b=>{b.value.fields.find(f=>f.id==='6b0775bea87c8').options.choices.reverse();}],
 ['changed existing variable rules', b=>{b.value.variables[0].rules.push(b.value.variables[0].rules[0]);}],
]) test(`refuses ${name} even with a caller-supplied current hash`, async () => {
 const before=structuredClone(fixture); edit(before); const h=harness({before});
 const r=await h.run({...input,expected_sha256:hash(before)});
 assert.ok(r.error); assert.equal(h.writes.length,0);
});

for (const extra of [{field_updates:[]},{replacements:[]},{field_updates:[{field_id:'x',property:'label',value_json:'"x"'}]}]) test(`refuses mixed edits ${JSON.stringify(extra)}`,async()=>{
 const h=harness(); assert.match((await h.run({...input,...extra})).error,/cannot be combined/); assert.equal(h.writes.length,0);
});

test('strict schema rejects arbitrary expressions, root JSON and unknown operations',()=>{
 const h=harness();
 for(const extra of [{variable:{name:'anything'}},{value_json:'{}'},{operation:'arbitrary'}]) assert.throws(()=>h.schema.parse({...input,...extra}));
});
test('pure proposal preserves string encoding and rejects duplicate targets',()=>{
 const h=harness(); const result=h.propose(JSON.stringify(fixture.value)); assert.equal(typeof result,'string'); assert.equal(JSON.parse(result).variables.length,16);
 const bad=structuredClone(fixture.value);bad.fields[1].id=bad.fields[0].id;assert.throws(()=>h.propose(bad),/ambiguous/);
});
test('apply requires exact current hash, plan and confirmation',async()=>{
 for(const extra of [{expected_sha256:'0'.repeat(64)},{plan_sha256:'0'.repeat(64),confirmation:'CONFIRM APPLY STAGING ROLLER MAINTENANCE'},{}]){
  const h=harness(); const r=await h.run({...input,action:'apply',...extra});assert.ok(r.error);assert.equal(h.writes.length,0);
 }
});
async function apply(h) {
 const preview=await h.run(input); assert.ok(!preview.error,preview.error);
 return h.run({...input,action:'apply',plan_sha256:preview.data.plan_sha256,confirmation:'CONFIRM APPLY STAGING ROLLER MAINTENANCE'});
}
test('successful apply uses only staging metadata and independently verifies the whole result',async()=>{
 const h=harness(); const r=await apply(h);assert.ok(!r.error,r.error);assert.equal(r.data.verified,true);assert.equal(r.data.sha256,hash(h.state));
 assert.equal(h.writes.length,1);assert.equal(h.reads,4);assert.equal(h.writes[0].environment,'staging');assert.equal(h.writes[0].path,'products/4788');
 assert.deepEqual(Object.keys(h.writes[0].body),['meta_data']);assert.equal(h.writes[0].body.meta_data[0].id,147941);
});
test('concurrent edit between preview/apply and write refuses without mutation',async()=>{
 const h=harness({readAt:(n,state)=>n===3?{...state,identity:{...state.identity,regular_price:'67'}}:undefined});
 assert.match((await apply(h)).error,/Concurrent edit/);assert.equal(h.writes.length,0);
});
test('failed write with original state independently confirmed never retries',async()=>{
 const h=harness({writeMode:'unchanged'});assert.match((await apply(h)).error,/original state verified/);assert.equal(h.writes.length,1);
});
test('uncertain write with a different state never overwrites or retries',async()=>{
 const h=harness({writeMode:'concurrent'});assert.match((await apply(h)).error,/refusing to overwrite/);assert.equal(h.writes.length,1);assert.equal(h.state.value.layout,'concurrent');
});
test('uncertain write with failed readback never retries',async()=>{
 const h=harness({writeMode:'unconfirmed',readAt:n=>n===4?new Error('readback unavailable'):undefined});assert.match((await apply(h)).error,/readback unavailable/);assert.equal(h.writes.length,1);
});
test('rollback is permitted only after actual expected-after state is independently read',async()=>{
 const h=harness({writeMode:'unconfirmed'});assert.match((await apply(h)).error,/rollback verified/);assert.equal(h.writes.length,2);assert.deepEqual(h.state,fixture);
});
test('unverified rollback is reported as an error, never success',async()=>{
 const h=harness({writeMode:'unconfirmed',readAt:(n,state)=>n===5?{...state,identity:{...state.identity,regular_price:'999'}}:undefined});assert.match((await apply(h)).error,/Rollback could not be verified/);assert.equal(h.writes.length,2);
});
test('legacy field-update preview still works without the fixed operation',async()=>{
 const h=harness();const {operation,...legacy}=input;const r=await h.run({...legacy,field_updates:[{field_id:'6b0775bea87c8',property:'label',value_json:'"Chain drive options reviewed"'}]});assert.ok(!r.error,r.error);assert.equal(h.writes.length,0);assert.equal(r.data.proposed.value.variables.length,15);
});
