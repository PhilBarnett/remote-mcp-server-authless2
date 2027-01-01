import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { transform } from "esbuild";
import { z } from "zod";
import { googleExactBudgetSchema, prepareExactBudget, verifyExactBudget } from "../src/tools/google-budget-controls.ts";

const customerId = "6610097637";
const change = {
	action: "SET_DAILY_BUDGET_AUD", budget_id: "456", expected_budget_name: "Shared Shopping",
	expected_current_daily_budget_aud: 22, new_daily_budget_aud: 32,
	expected_member_campaigns: [
		{ campaign_id: "123", expected_campaign_name: "High Bid" },
		{ campaign_id: "124", expected_campaign_name: "Low Bid" },
	],
};
function setup() {
	const state = {
		account: [{ customer: { id: customerId, currencyCode: "AUD", timeZone: "Australia/Sydney" } }],
		budget: [{ campaignBudget: { id: "456", resourceName: `customers/${customerId}/campaignBudgets/456`,
			name: "Shared Shopping", status: "ENABLED", period: "DAILY", amountMicros: "22000000", explicitlyShared: true } }],
		members: change.expected_member_campaigns.map((c, i) => ({ campaign: { id: c.campaign_id,
			name: c.expected_campaign_name, resourceName: `customers/${customerId}/campaigns/${c.campaign_id}`,
			campaignBudget: `customers/${customerId}/campaignBudgets/456`, status: i ? "PAUSED" : "ENABLED" } })),
	};
	const calls = [];
	const search = async (q) => {
		calls.push(q);
		return structuredClone(q.endsWith("FROM customer") ? state.account : q.includes("FROM campaign_budget") ? state.budget : state.members);
	};
	return { state, search, calls };
}
test("exact shared $22 to $32 is one amount-only mutation, includes paused members, with exact rollback", async () => {
	const s = setup(), p = await prepareExactBudget(s.search, customerId, change);
	assert.equal(p.planned.after_daily_budget_aud, 32);
	assert.equal(p.planned.budget.members.length, 2);
	assert.deepEqual(p.operations, [{ campaignBudgetOperation: { update: {
		resourceName: `customers/${customerId}/campaignBudgets/456`, amountMicros: "32000000",
	}, updateMask: "amount_micros" } }]);
	assert.equal(p.rollback[0].campaignBudgetOperation.update.amountMicros, "22000000");
	assert.ok(s.calls.every((q) => q.startsWith("SELECT ")));
	s.state.budget[0].campaignBudget.amountMicros = "32000000";
	await verifyExactBudget(s.search, customerId, p.planned, true);
	s.state.budget[0].campaignBudget.amountMicros = "22000000";
	await verifyExactBudget(s.search, customerId, p.planned, false);
});
test("same generic path supports decreases, cents, individual budgets, deterministic no-op", async () => {
	for (const amount of [12.34, 22, 32, 500]) {
		const s = setup();
		s.state.budget[0].campaignBudget.explicitlyShared = false;
		s.state.members.pop();
		const p = await prepareExactBudget(s.search, customerId, { ...change,
			expected_member_campaigns: change.expected_member_campaigns.slice(0, 1), new_daily_budget_aud: amount });
		assert.equal(p.planned.after_daily_budget_aud, amount);
		assert.equal(p.operations.length, amount === 22 ? 0 : 1);
	}
});
test("invalid amounts, unrecognised fields, injection and incomplete expected membership are rejected", async () => {
	for (const edits of [
		{ new_daily_budget_aud: 0 }, { new_daily_budget_aud: -1 }, { new_daily_budget_aud: 500.01 },
		{ new_daily_budget_aud: 32.001 }, { new_daily_budget_aud: NaN }, { new_daily_budget_aud: Infinity },
		{ budget_id: "456 OR 1=1" }, { status: "ENABLED" },
		{ expected_member_campaigns: [] },
	]) assert.equal(googleExactBudgetSchema.safeParse({ ...change, ...edits }).success, false);
	for (const members of [change.expected_member_campaigns.slice(0, 1), [change.expected_member_campaigns[0], change.expected_member_campaigns[0]],
		[{ campaign_id: "123", expected_campaign_name: "Wrong" }, change.expected_member_campaigns[1]]]) {
		const s = setup();
		await assert.rejects(prepareExactBudget(s.search, customerId, { ...change, expected_member_campaigns: members }));
	}
});
test("currency, ownership, period, missing values, stale amount and truncated/duplicate membership fail closed", async () => {
	for (const edit of [
		(s) => { s.account[0].customer.currencyCode = "USD"; },
		(s) => { s.account[0].customer.id = "9999999999"; },
		(s) => { s.budget[0].campaignBudget.resourceName = "customers/9999999999/campaignBudgets/456"; },
		(s) => { s.budget[0].campaignBudget.name = "Different"; },
		(s) => { s.budget[0].campaignBudget.period = "CUSTOM_PERIOD"; },
		(s) => { s.budget[0].campaignBudget.status = "REMOVED"; },
		(s) => { delete s.budget[0].campaignBudget.explicitlyShared; },
		(s) => { delete s.budget[0].campaignBudget.amountMicros; },
		(s) => { s.budget[0].campaignBudget.amountMicros = "23000000"; },
		(s) => { s.members[0].campaign.campaignBudget = "wrong"; },
		(s) => { s.members = []; },
		(s) => { s.members.push(s.members[0]); },
		(s) => { s.members = Array(2001).fill(s.members[0]); },
	]) {
		const s = setup(); edit(s.state);
		await assert.rejects(prepareExactBudget(s.search, customerId, change));
	}
});
test("post-write membership/name/status drift is never reported as verified", async () => {
	for (const edit of [
		(s) => { s.members[0].campaign.name = "Changed"; },
		(s) => { s.members[0].campaign.status = "PAUSED"; },
		(s) => { s.budget[0].campaignBudget.explicitlyShared = false; },
		(s) => { s.budget[0].campaignBudget.amountMicros = "33000000"; },
	]) {
		const s = setup(), p = await prepareExactBudget(s.search, customerId, change);
		s.state.budget[0].campaignBudget.amountMicros = "32000000"; edit(s.state);
		await assert.rejects(verifyExactBudget(s.search, customerId, p.planned, true));
	}
});

// Exercise the real server schema, plan builder and verifier, not a test copy.
const source = await readFile("src/index.ts", "utf8");
const schemaText = source.slice(source.indexOf("const googleAdsCampaignChangeSchema ="), source.indexOf("async function getGoogleAdsCampaignControlSnapshot("));
const functions = source.slice(source.indexOf("async function readGoogleCampaignStatusControl("), source.indexOf("const ZIPGRIP_ASSET_REQUIREMENTS ="));
const compiled = await transform(schemaText + functions + "\nreturn { schema: googleAdsCampaignChangeSchema, build: buildGoogleAdsCampaignChangePlan, verify: verifyGoogleAdsCampaignChangePlan };", { loader: "ts", format: "cjs", target: "es2022" });
function integrated(s) {
	return new Function("z", "googleExactBudgetSchema", "prepareExactBudget", "verifyExactBudget", "googleAdsSearch", "getGoogleAdsConfig", "sha256Hex", compiled.code)(
		z, googleExactBudgetSchema, prepareExactBudget, verifyExactBudget, s.search,
		() => ({ customerId }), (bytes) => createHash("sha256").update(bytes).digest("hex"));
}
test("real tool plan accepts exact increase over25%, hashes member state, verifies and rejects duplicate budget writes", async () => {
	const s = setup(), api = integrated(s);
	const args = api.schema.parse({ changes: [change] });
	const before = await api.build(args);
	assert.equal(before.mutateOperations.length, 1);
	s.state.members.reverse();
	assert.equal((await api.build(args)).planSha256, before.planSha256, "API row ordering must not invalidate a preview");
	s.state.members[0].campaign.status = "ENABLED";
	assert.notEqual((await api.build(args)).planSha256, before.planSha256, "status drift invalidates approved hash");
	await assert.rejects(api.build({ changes: [change, change] }), /once/);
	s.state.members[0].campaign.status = "PAUSED";
	s.state.budget[0].campaignBudget.amountMicros = "32000000";
	await api.verify(before.plannedChanges, true);
	assert.equal(api.schema.safeParse({ changes: [{ action: "INCREASE_DAILY_BUDGET_PERCENT", campaign_id: "123", expected_campaign_name: "High Bid", increase_percent: 45.45 }] }).success, false);
});

const registrations = source.slice(source.indexOf('\tserver.registerTool(\n\t\t"preview_google_ads_campaign_changes"'), source.indexOf('\tserver.registerTool(\n\t\t"preview_google_ads_product_pmax_paused"'));
const flowCode = await transform(schemaText + functions + registrations + "\nreturn handlers;", { loader: "ts", format: "cjs", target: "es2022" });
function flow(s, mutate) {
	const handlers = {};
	return new Function("z", "googleExactBudgetSchema", "prepareExactBudget", "verifyExactBudget", "googleAdsSearch", "getGoogleAdsConfig", "sha256Hex", "server", "handlers", "googleAdsMutate", "toolResult", "toolError", "GOOGLE_ADS_CAMPAIGN_CHANGE_CONFIRMATION", "GOOGLE_ADS_CAMPAIGN_MAX_DAILY_BUDGET_AUD", "getProductPmaxAssetState", "getGoogleAdsCampaignControlSnapshot", flowCode.code)(
		z, googleExactBudgetSchema, prepareExactBudget, verifyExactBudget, s.search,
		() => ({ customerId }), (bytes) => createHash("sha256").update(bytes).digest("hex"),
		{ registerTool: (name, config, fn) => { handlers[name] = (args) => fn(config.inputSchema.parse(args)); } },
		handlers, mutate, (x) => x, (e) => ({ error: e.message }), "CONFIRM APPLY GOOGLE ADS CAMPAIGN CHANGES", 500, s.pmaxState, s.controlSnapshot);
}
test("actual preview/apply callbacks validateOnly, require confirmation/hash and verify $32; replay refuses a second write", async () => {
	const s = setup(), calls = [];
	const api = flow(s, async (ops, validateOnly) => {
		calls.push({ ops, validateOnly });
		if (!validateOnly) s.state.budget[0].campaignBudget.amountMicros = ops[0].campaignBudgetOperation.update.amountMicros;
	});
	const preview = await api.preview_google_ads_campaign_changes({ changes: [change] });
	assert.equal(preview.write_performed, false);
	assert.equal(calls.length, 1); assert.equal(calls[0].validateOnly, true);
	const args = { changes: [change], expected_plan_sha256: preview.plan_sha256, confirmation: "CONFIRM APPLY GOOGLE ADS CAMPAIGN CHANGES" };
	assert.throws(() => api.apply_google_ads_campaign_changes_guarded({ ...args, confirmation: "yes" }));
	const wrongHash = await api.apply_google_ads_campaign_changes_guarded({ ...args, expected_plan_sha256: "0".repeat(64) });
	assert.match(wrongHash.error, /changed after preview/);
	assert.equal(calls.length, 1);
	const applied = await api.apply_google_ads_campaign_changes_guarded(args);
	assert.equal(applied.verified, true); assert.equal(applied.updated, true);
	assert.equal(calls.filter((c) => !c.validateOnly).length, 1);
	assert.match((await api.apply_google_ads_campaign_changes_guarded(args)).error, /Current budget changed/);
	assert.equal(calls.filter((c) => !c.validateOnly).length, 1);
});
test("changed membership after preview and validation failure cannot write", async () => {
	for (const failure of ["member", "validation"]) {
		const s = setup(); let failValidation = false, writes = 0;
		const api = flow(s, async (_ops, validateOnly) => {
			if (validateOnly && failValidation) throw new Error("Validation failed");
			if (!validateOnly) writes++;
		});
		const p = await api.preview_google_ads_campaign_changes({ changes: [change] });
		if (failure === "member") s.state.members[1].campaign.status = "ENABLED";
		else failValidation = true;
		const r = await api.apply_google_ads_campaign_changes_guarded({ changes: [change], expected_plan_sha256: p.plan_sha256, confirmation: "CONFIRM APPLY GOOGLE ADS CAMPAIGN CHANGES" });
		assert.ok(r.error); assert.equal(writes, 0);
	}
});
test("post-write read failure restores exact original budget, but concurrent external change is never overwritten", async () => {
	for (const concurrent of [false, true]) {
		const s = setup(), baseSearch = s.search; let failRead = false, writes = 0;
		s.search = async (q) => {
			if (failRead) { failRead = false; throw new Error("Temporary verification failure"); }
			return baseSearch(q);
		};
		const api = flow(s, async (ops, validateOnly) => {
			if (validateOnly) return;
			writes++;
			s.state.budget[0].campaignBudget.amountMicros = ops[0].campaignBudgetOperation.update.amountMicros;
			if (writes === 1) {
				failRead = true;
				if (concurrent) s.state.budget[0].campaignBudget.amountMicros = "35000000";
			}
		});
		const p = await api.preview_google_ads_campaign_changes({ changes: [change] });
		const result = await api.apply_google_ads_campaign_changes_guarded({ changes: [change], expected_plan_sha256: p.plan_sha256, confirmation: "CONFIRM APPLY GOOGLE ADS CAMPAIGN CHANGES" });
		assert.match(result.error, concurrent ? /rollback could not be verified/ : /exact rollback succeeded/);
		assert.equal(writes, concurrent ? 1 : 2);
		assert.equal(s.state.budget[0].campaignBudget.amountMicros, concurrent ? "35000000" : "22000000");
	}
});

const zip = {action:"ENABLE_ZIPGRIP_CAMPAIGN", campaign_id:"24223451940", expected_campaign_name:"BM Online PMax — ZipGrip", expected_daily_budget_aud:30};
function zipFixture() {
	const s = setup();
	const budget = s.state.budget[0].campaignBudget;
	Object.assign(budget,{id:"15856078709",resourceName:"customers/6610097637/campaignBudgets/15856078709",name:zip.expected_campaign_name,amountMicros:"30000000",explicitlyShared:false});
	const member = {id:zip.campaign_id,name:zip.expected_campaign_name,resourceName:"customers/6610097637/campaigns/24223451940",campaignBudget:budget.resourceName,status:"PAUSED"};
	s.state.members = [{campaign:member}];
	const videos = ["452593033082","452763438246","452763677106"].map(id=>({asset:{id},assetGroupAsset:{resourceName:"group/"+id,status:"ENABLED",fieldType:"YOUTUBE_VIDEO",policySummary:{approvalStatus:"APPROVED"}}}));
	const image = {asset:{id:"452674220798"},assetGroupAsset:{resourceName:"group/image",status:"ENABLED",fieldType:"MARKETING_IMAGE"}};
	const brands = ["452674193243","452674196756","452674220816","452674220885","452674220975","452843198544"].map(id=>({asset:{id},campaignAsset:{resourceName:"campaign/"+id,status:"ENABLED",fieldType:"SITELINK"}}));
	brands.push({asset:{id:"452674196750"},campaignAsset:{resourceName:"campaign/logo",status:"ENABLED",fieldType:"LANDSCAPE_LOGO"}});
	const group = {resourceName:"customers/6610097637/assetGroups/6745778074",name:"ZipGrip blinds",status:"ENABLED",finalUrls:["https://online.blindmotion.com.au/zipsided-outdoor-blinds/"]};
	s.pmaxState = async args => {
		assert.equal(args.campaignId,zip.campaign_id);
		assert.equal(args.assetGroupId,"6745778074");
		assert.equal(args.allowExistingZipGrip,true);
		return {campaign:{...member,advertisingChannelType:"PERFORMANCE_MAX"}, asset_group:group, minimum_complete:true,
			brand_guidelines_enabled:true,asset_group_assets:[...videos,image],campaign_brand_assets:brands};
	};
	return {s,member,budget,group,brands,videos};
}
test("exact ZipGrip status-only restart validates and independently verifies without changing budget, links or other campaigns", async () => {
	const f=zipFixture(), calls=[];
	const api=flow(f.s,async (ops,validateOnly)=>{
		calls.push({ops,validateOnly});
		assert.deepEqual(ops,[{campaignOperation:{update:{resourceName:f.member.resourceName,status:"ENABLED"},updateMask:"status"}}]);
		if(!validateOnly) f.member.status="ENABLED";
	});
	const p=await api.preview_google_ads_campaign_changes({changes:[zip]});
	assert.equal(p.api_validation_passed,true);
	assert.equal(p.changes[0].before_daily_budget_aud,30);
	assert.equal(p.changes[0].after_daily_budget_aud,30);
	assert.equal(f.member.status,"PAUSED");
	const r=await api.apply_google_ads_campaign_changes_guarded({changes:[zip],expected_plan_sha256:p.plan_sha256,confirmation:"CONFIRM APPLY GOOGLE ADS CAMPAIGN CHANGES"});
	assert.equal(r.verified,true);assert.equal(r.updated,true);
	assert.equal(f.member.status,"ENABLED");assert.equal(f.budget.amountMicros,"30000000");
	assert.equal(calls.filter(x=>!x.validateOnly).length,1);
	const again=await api.apply_google_ads_campaign_changes_guarded({changes:[zip],expected_plan_sha256:p.plan_sha256,confirmation:"CONFIRM APPLY GOOGLE ADS CAMPAIGN CHANGES"});
	assert.ok(again.error);assert.equal(calls.filter(x=>!x.validateOnly).length,1);
});
test("ZipGrip restart must match exact identity, sole budget, existing assets and current hash; cannot combine changes",async()=>{
	for(const edit of [
		f=>{f.budget.amountMicros="31000000";},
		f=>{f.budget.explicitlyShared=true;},
		f=>{f.member.status="ENABLED";},
		f=>{f.group.status="PAUSED";},
		f=>{f.brands.pop();},
		f=>{f.videos[0].assetGroupAsset.policySummary.approvalStatus="DISAPPROVED";},
	]){
		const f=zipFixture(); edit(f);let writes=0;
		const api=flow(f.s,async()=>{writes++;});
		assert.ok((await api.preview_google_ads_campaign_changes({changes:[zip]})).error);assert.equal(writes,0);
	}
	const f=zipFixture();let writes=0;const api=flow(f.s,async(_ops,validateOnly)=>{if(!validateOnly)writes++;});
	assert.throws(()=>api.preview_google_ads_campaign_changes({changes:[{...zip,campaign_id:"123"}]}));
	assert.throws(()=>api.preview_google_ads_campaign_changes({changes:[{...zip,expected_daily_budget_aud:31}]}));
	assert.ok((await api.preview_google_ads_campaign_changes({changes:[zip,zip]})).error);
	const p=await api.preview_google_ads_campaign_changes({changes:[zip]});
	f.brands[0].campaignAsset.resourceName="different link";
	const r=await api.apply_google_ads_campaign_changes_guarded({changes:[zip],expected_plan_sha256:p.plan_sha256,confirmation:"CONFIRM APPLY GOOGLE ADS CAMPAIGN CHANGES"});
	assert.match(r.error,/changed after preview/);assert.equal(writes,0);
});

test("generic campaign pause/resume validates exact shared budget membership and existing child status, changes only the requested parent's status",async()=>{
	const s=setup(), target=s.state.members[1].campaign, budget=s.state.budget[0].campaignBudget;
	const children=[{adGroup:{id:"99",resourceName:"customers/6610097637/adGroups/99",status:"ENABLED"}}];
	const oldSearch=s.search;
	s.search=async q=>q.includes("FROM ad_group")?structuredClone(children):oldSearch(q);
	s.controlSnapshot=async(id,name)=>{
		assert.equal(id,target.id);assert.equal(name,target.name);
		return {campaign:{id:target.id,name:target.name,status:target.status,resource_name:target.resourceName,advertising_channel_type:"SHOPPING"},
			budget:{resource_name:budget.resourceName,amount_micros:budget.amountMicros}};
	};
	const calls=[];const api=flow(s,async(ops,validateOnly)=>{
		calls.push({ops,validateOnly});
		assert.equal(ops.length,1);assert.equal(ops[0].campaignOperation.update.resourceName,target.resourceName);
		assert.equal(ops[0].campaignOperation.updateMask,"status");if(!validateOnly)target.status=ops[0].campaignOperation.update.status;
	});
	const args={action:"SET_CAMPAIGN_STATUS",campaign_id:target.id,expected_campaign_name:target.name,expected_current_status:"PAUSED",new_status:"ENABLED",
		budget_id:change.budget_id,expected_budget_name:change.expected_budget_name,expected_daily_budget_aud:22,expected_member_campaigns:change.expected_member_campaigns};
	const p=await api.preview_google_ads_campaign_changes({changes:[args]});
	assert.equal(p.api_validation_passed,true);
	assert.equal(target.status,"PAUSED");assert.equal(calls.filter(x=>!x.validateOnly).length,0);
	children[0].adGroup.status="PAUSED";
	const stale=await api.apply_google_ads_campaign_changes_guarded({changes:[args],expected_plan_sha256:p.plan_sha256,confirmation:"CONFIRM APPLY GOOGLE ADS CAMPAIGN CHANGES"});
	assert.ok(stale.error);assert.equal(calls.filter(x=>!x.validateOnly).length,0);
	children[0].adGroup.status="ENABLED";
	const r=await api.apply_google_ads_campaign_changes_guarded({changes:[args],expected_plan_sha256:p.plan_sha256,confirmation:"CONFIRM APPLY GOOGLE ADS CAMPAIGN CHANGES"});
	assert.equal(r.verified,true);assert.equal(target.status,"ENABLED");assert.equal(budget.amountMicros,"22000000");assert.equal(s.state.members[0].campaign.status,"ENABLED");
	const pause={...args,expected_current_status:"ENABLED",new_status:"PAUSED"};
	const p2=await api.preview_google_ads_campaign_changes({changes:[pause]});
	const r2=await api.apply_google_ads_campaign_changes_guarded({changes:[pause],expected_plan_sha256:p2.plan_sha256,confirmation:"CONFIRM APPLY GOOGLE ADS CAMPAIGN CHANGES"});
	assert.equal(r2.verified,true);assert.equal(target.status,"PAUSED");assert.equal(s.state.members[0].campaign.status,"ENABLED");
});
const diagnosticText=source.slice(source.indexOf("const readGoogleAdsOperationsDiagnostic ="),source.indexOf("const registerGoogleAdsPerformanceTool ="));
const diagnosticCode=await transform(diagnosticText+"\nreturn readGoogleAdsOperationsDiagnostic;",{loader:"ts",format:"cjs",target:"es2022"});
function diagnostic(search){return new Function("googleAdsSearch","getGoogleAdsConfig",diagnosticCode.code)(search,()=>({customerId}));}
test("account-wide PMax inventory discovers all groups, separates advertiser and automatic assets and shared scope coverage",async()=>{
	const g=id=>({campaign:{id:"11",resourceName:"customers/6610097637/campaigns/11",status:"ENABLED"},assetGroup:{id,resourceName:"customers/6610097637/assetGroups/"+id,status:"ENABLED",adStrength:"AVERAGE"}});
	const link=(id,source,approvalStatus)=>({assetGroup:{id},assetGroupAsset:{fieldType:"YOUTUBE_VIDEO",status:"ENABLED",source,policySummary:{approvalStatus}},asset:{id}});
	const queries=[];
	const run=diagnostic(async q=>{
		queries.push(q);
		if(q.endsWith("FROM customer"))return [{customer:{id:customerId,currencyCode:"AUD",timeZone:"Australia/Sydney"}}];
		if(q.includes("FROM asset_group_asset"))return [link("21","ADVERTISER","APPROVED"),link("22","AUTOMATICALLY_CREATED","UNKNOWN")];
		if(q.includes("FROM asset_group "))return [g("21"),g("22")];
		if(q.includes("FROM campaign_asset"))return [{campaign:{id:"11"},campaignAsset:{fieldType:"SITELINK",status:"ENABLED"},asset:{id:"3"}}];
		if(q.includes("FROM customer_asset"))return [];
		throw new Error("unexpected "+q);
	});
	const r=await run({start_date:"2027-01-01",end_date:"2027-01-01",operations_diagnostic:{action:"pmax_inventory"}});
	assert.equal(r.coverage_complete,true);assert.equal(r.group_count,2);assert.equal(r.groups[0].group_link_counts.YOUTUBE_VIDEO.approved,1);assert.equal(r.groups[1].group_link_counts.YOUTUBE_VIDEO.automatically_created,1);assert.equal(r.groups[1].group_link_counts.YOUTUBE_VIDEO.unknown_policy,1);
	assert.equal(r.groups[0].campaign_link_counts.SITELINK.enabled,1);
	assert.ok(queries.every(q=>q.startsWith("SELECT ")));
	await assert.rejects(run({start_date:"2027-01-01",end_date:"2027-01-01",operations_diagnostic:{action:"pmax_inventory",include_assets:true}}),/exact asset group ID/);
});
test("change history and conversion-action diagnostics are bounded, current-account verified, and explicitly report truncated coverage",async()=>{
	const queries=[];const run=diagnostic(async q=>{
		queries.push(q);if(q.endsWith("FROM customer"))return [{customer:{id:customerId,currencyCode:"AUD",timeZone:"Australia/Sydney"}}];
		if(q.includes("FROM change_event"))return Array(1001).fill({changeEvent:{clientType:"GOOGLE_ADS_API"}});
		if(q.includes("FROM conversion_action"))return [{conversionAction:{id:"1",primaryForGoal:true}}];
		throw new Error("unexpected "+q);
	});
	const r=await run({start_date:"2026-12-27",end_date:"2027-01-01",operations_diagnostic:{action:"change_history"}});
	assert.equal(r.coverage_complete,false);assert.equal(r.returned_count,1000);assert.ok(!queries[1].includes("user_email"));
	await assert.rejects(run({start_date:"2026-10-01",end_date:"2027-01-01",operations_diagnostic:{action:"change_history"}}),/1–30/);
	const v=await run({start_date:"2027-01-01",end_date:"2027-01-01",operations_diagnostic:{action:"conversion_actions"}});
	assert.equal(v.data[0].conversionAction.primaryForGoal,true);assert.equal(v.coverage_complete,true);
});
