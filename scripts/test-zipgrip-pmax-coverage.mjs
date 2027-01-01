import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createHash } from "node:crypto";

const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const start = source.indexOf("// Additive repair is separate from the initial asset bootstrap.");
const end = source.indexOf("/* Guarded Google Ads creation tools.", start);
assert.ok(start >= 0 && end > start);
const code = stripTypeScriptTypes(source.slice(start, end));
const chain = new Proxy(function() {}, { get: () => chain, apply: () => chain });
const image = {id:"99", resourceName:"customers/6610097637/assets/99", type:"IMAGE", name:"Koolewong landscape", imageAsset:{fullSize:{widthPixels:1200,heightPixels:628}, fileSize:10000}};
const old = {assetGroupAsset:{resourceName:"customers/6610097637/assetGroupAssets/6745778074~1~MARKETING_IMAGE", status:"ENABLED", fieldType:"MARKETING_IMAGE"}, asset:{id:"1"}};
const added = {assetGroupAsset:{resourceName:"customers/6610097637/assetGroupAssets/6745778074~99~MARKETING_IMAGE", status:"ENABLED", fieldType:"MARKETING_IMAGE"}, asset:image};
const request = {mode:"preview", images:[{field_type:"MARKETING_IMAGE", name:image.name, existing_asset_id:"99"}]};
function fixture({lostOld=false, existingSitelinks=[], changedBeforeApply=false}={}) {
	let handler, written=false, reads=0;
	const calls=[];
	const state = () => ({
		campaign:{resourceName:"customers/6610097637/campaigns/24223451940", status:"PAUSED"},
		asset_group:{name:"ZipGrip blinds", resourceName:"customers/6610097637/assetGroups/6745778074", status:"ENABLED", adStrength:"AVERAGE"},
		brand_guidelines_enabled:true, counts:{MARKETING_IMAGE:written?4:3}, asset_group_assets:written?(lostOld?[added]:[old,added]):[old],
		campaign_brand_assets:[],
	});
	const deps = {
		server:{registerTool(name, schema, cb) {assert.equal(name,"manage_zipgrip_pmax_asset_coverage"); handler=cb;}},
		z:chain,
		getProductPmaxAssetState:async args => {
			assert.equal(args.campaignId,"24223451940"); assert.equal(args.assetGroupId,"6745778074"); assert.equal(args.productId,1301);
			reads++;
			const s=state();
			if(changedBeforeApply && reads>=3 && !written) s.asset_group_assets=[{...old,assetGroupAsset:{...old.assetGroupAsset,status:"PAUSED"}}];
			return s;
		},
		googleAdsSearch:async query => {
			if(query.includes("FROM campaign_asset")) return existingSitelinks;
			if(query.includes("FROM customer_asset")) return [];
			if(query.includes("asset.id = 99")) return [{asset:image}];
			if(query.includes("FROM asset")) return [];
			throw new Error("Unexpected query: "+query);
		},
		getGoogleAdsConfig:()=>({customerId:"6610097637"}),
		productPmaxAssetResource:id=>"customers/6610097637/assets/"+id,
		productPmaxCampaignResource:id=>"customers/6610097637/campaigns/"+id,
		validatePmaxExistingImage:()=>{},
		validateZipGripImage:()=>{},
		bytesToBase64:bytes=>Buffer.from(bytes).toString("base64"),
		buildProductPmaxAssetLinkOperation:(campaign,group,asset,field)=>({assetGroupAssetOperation:{create:{assetGroup:"customers/6610097637/assetGroups/"+group,asset,fieldType:field,status:"ENABLED"}}}),
		googleAdsMutate:async (ops,validateOnly)=>{
			calls.push({ops,validateOnly});
			assert.ok(ops.every(op=>Object.keys(op).every(k=>["assetGroupAssetOperation","campaignAssetOperation","assetOperation"].includes(k))));
			if(!validateOnly) written=true;
		},
		sha256Hex:async bytes=>createHash("sha256").update(bytes).digest("hex"),
		toolResult:data=>data,
		toolError:error=>({error:error.message}),
	};
	new Function(...Object.keys(deps),code)(...Object.values(deps));
	return {run:handler,calls};
}
test("audit is read only and preview validates without applying",async()=>{
	const f=fixture();
	assert.equal((await f.run({mode:"audit"})).read_only,true);
	assert.equal(f.calls.length,0);
	const preview=await f.run(request);
	assert.equal(preview.preview_only,true);
	assert.equal(f.calls.length,1);
	assert.equal(f.calls[0].validateOnly,true);
	assert.match(preview.plan_sha256,/^[a-f0-9]{64}$/);
});
test("apply requires current preview hash and cannot change status",async()=>{
	const f=fixture();
	const preview=await f.run(request);
	const missing=await f.run({...request,mode:"apply"});
	assert.match(missing.error,/confirmation/);
	const stale=await f.run({...request,mode:"apply",expected_plan_sha256:"0".repeat(64),confirmation:"CONFIRM ADD ZIPGRIP PMAX COVERAGE ASSETS"});
	assert.match(stale.error,/stale/);
	assert.equal(f.calls.filter(x=>!x.validateOnly).length,0);
	const applied=await f.run({...request,mode:"apply",expected_plan_sha256:preview.plan_sha256,confirmation:"CONFIRM ADD ZIPGRIP PMAX COVERAGE ASSETS"});
	assert.equal(applied.applied,true);
	assert.equal(applied.campaign_status,"PAUSED");
	assert.equal(applied.activation_performed,false);
	assert.equal(applied.verified_links[0].asset.id,"99");
	assert.equal(f.calls.filter(x=>!x.validateOnly).length,1);
});
test("changed links after validation prevent the write",async()=>{
	const f=fixture({changedBeforeApply:true});
	const preview=await f.run(request);
	const result=await f.run({...request,mode:"apply",expected_plan_sha256:preview.plan_sha256,confirmation:"CONFIRM ADD ZIPGRIP PMAX COVERAGE ASSETS"});
	assert.match(result.error,/changed after validation/);
	assert.equal(f.calls.filter(x=>!x.validateOnly).length,0);
});
test("do not duplicate an existing or paused sitelink",async()=>{
	const url="https://online.blindmotion.com.au/fabric-sample/";
	const f=fixture({existingSitelinks:[{campaignAsset:{resourceName:"existing",status:"PAUSED"},asset:{finalUrls:[url]}}]});
	const result=await f.run({mode:"preview",sitelinks:[{link_text:"Free Fabric Samples",final_url:url}]});
	assert.match(result.error,/Duplicate/);
	assert.equal(f.calls.length,0);
});
test("independent verification catches loss of an existing link",async()=>{
	const f=fixture({lostOld:true});
	const preview=await f.run(request);
	const result=await f.run({...request,mode:"apply",expected_plan_sha256:preview.plan_sha256,confirmation:"CONFIRM ADD ZIPGRIP PMAX COVERAGE ASSETS"});
	assert.match(result.error,/verification incomplete/);
});

test("new image preview hashes actual supplied bytes and rejects mismatches",async()=>{
	const f=fixture();
	const bytes=Buffer.from("fixture");
	const img={field_type:"MARKETING_IMAGE",name:"Koolewong still",data_base64:bytes.toString("base64"),mime_type:"image/jpeg",sha256:"0".repeat(64)};
	const bad=await f.run({mode:"preview",images:[img]});
	assert.match(bad.error,/SHA256/);
	assert.equal(f.calls.length,0);
	const result=await f.run({mode:"preview",images:[{...img,sha256:createHash("sha256").update(bytes).digest("hex")}]});
	assert.equal(result.preview_only,true);
	assert.equal(f.calls[0].validateOnly,true);
	assert.equal(f.calls[0].ops[0].assetOperation.create.imageAsset.data,img.data_base64);
	assert.equal(result.additions[0].field,"MARKETING_IMAGE");
});
