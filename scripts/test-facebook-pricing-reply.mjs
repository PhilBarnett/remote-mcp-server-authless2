import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

const bundle = await build({
	entryPoints: ["src/tools/facebook-pricing-reply.ts"],
	bundle: true,
	write: false,
	format: "esm",
	platform: "node",
});
const { runFacebookPricingReply, facebookPricingReplySchema } = await import(
	"data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64")
);

const pageId = "495035137016242";
const postId = "1732342868000642";
const commentId = "122200693178604315_1413041074146181";
const replyId = "122200693178604315_1012260561218556";
const input = { action: "publish", page_id: pageId, post_id: postId, comment_id: commentId };
const config = { apiVersion: "v25.0", adAccountId: "act_99", accessToken: "ads-token" };
const comment = {
	from: { id: "123456789" }, id: commentId, message: "how much for 2mx2m?", comment_count: 0,
	can_comment: true, created_time: new Date(Date.now() - 60_000).toISOString(),
};

function setup({ granted = true, found = comment, latest = found, caption = "Straight Drop Outdoor Blinds", failure = false, owner = pageId, replyEdge = { data: [] }, replyReadFailure = false, finalReplyEdge, finalReplyReadFailure = false } = {}) {
	const writes = [];
	let reserved = false;
	let saved;
	let replyReads = 0;
	const ledger = {
		async reserve() {
			if (reserved) return false;
			reserved = true;
			return true;
		},
		async save(id) { saved = id; },
	};
	const fetcher = async (url, options) => {
		const request = new URL(url);
		assert.equal(request.origin, "https://graph.facebook.com");
		assert.equal(request.searchParams.has("access_token"), false);
		const path = request.pathname.replace("/v25.0/", "");
		if (path === "me/permissions") {
			assert.equal(options.headers.Authorization, "Bearer social-token");
			return Response.json({ data: granted ? [{ permission: "pages_manage_engagement", status: "granted" }] : [] });
		}
		if (path === pageId) return Response.json({ id: pageId, access_token: "page-token" });
		assert.equal(options.headers.Authorization, "Bearer page-token");
		if (options.method === "POST") {
			assert.equal(path, commentId + "/comments");
			assert.equal(options.redirect, "manual");
			writes.push(options.body.get("message"));
			if (failure) throw new Error("Uncertain write");
			return Response.json({ id: replyId });
		}
		if (path === postId + "/comments") return Response.json({ data: [found] });
		if (path === postId) {
			return Response.json({ id: postId, from: { id: owner }, permalink_url: "https://www.facebook.com/reel/" + postId + "/", description: caption });
		}
		if (path === commentId + "/comments") {
			replyReads++;
			if (replyReadFailure || (replyReads > 1 && finalReplyReadFailure)) throw new Error("Reply read unavailable");
			return Response.json(replyReads > 1 && finalReplyEdge !== undefined ? finalReplyEdge : replyEdge);
		}
		if (path === commentId) return Response.json(latest);
		if (path === replyId) {
			return Response.json({ id: replyId, parent: { id: commentId }, from: { id: pageId }, message: writes[0] });
		}
		assert.fail("Unexpected path " + path);
	};
	return {
		run: (action = "publish") => runFacebookPricingReply({ ...input, action }, config, "social-token", ledger, fetcher),
		writes,
		saved: () => saved,
		reserved: () => reserved,
	};
}

test("refuses arbitrary message content and unknown Pages", () => {
	assert.equal(facebookPricingReplySchema.safeParse({ ...input, message: "Write this" }).success, false);
	assert.equal(facebookPricingReplySchema.safeParse({ ...input, page_id: "44" }).success, false);
});

test("previews a Straight Drop reply without attempting to publish", async () => {
	const mock = setup({ granted: false });
	const result = await mock.run("preview");
	assert.equal(result.outcome, "eligible");
	assert.match(result.message, /straightdrop-outdoor-blinds/);
	assert.equal(result.publish_permission_reported, false);
	assert.equal(mock.writes.length, 0);
});

test("publishes once for concurrent invocations and verifies the reply author and parent", async () => {
	const mock = setup();
	const results = await Promise.all([mock.run(), mock.run()]);
	assert.deepEqual(results.map(result => result.outcome).sort(), ["already_attempted", "published"]);
	assert.equal(mock.writes.length, 1);
	assert.equal(mock.saved(), replyId);
});

test("never repeats a write after a timeout or ambiguous result", async () => {
	const mock = setup({ failure: true });
	assert.equal((await mock.run()).outcome, "unconfirmed");
	assert.equal((await mock.run()).outcome, "already_attempted");
	assert.equal(mock.writes.length, 1);
});

test("skips missing permission, mismatched ownership, replies, changed text and ambiguous or unrelated enquiries", async () => {
	for (const options of [
		{ granted: false },
		{ owner: "22" },
		{ found: { ...comment, id: "44" } },
		{ found: { ...comment, comment_count: 1 } },
		{ latest: { ...comment, comment_count: 1 } },
		{ latest: { ...comment, message: "Changed" } },
		{ found: { ...comment, message: "How much, and can you check my existing order?" } },
	]) {
		const mock = setup(options);
		assert.equal((await mock.run()).outcome, "review");
		assert.equal(mock.writes.length, 0);
	}
});

test("refuses malformed and Page author identities before preview or publication", async () => {
 for (const from of [{}, { id: "" }, { id: "abc" }, { id: 123 }, { id: pageId }]) {
  const mock = setup({ found: { ...comment, from } });
  for (const action of ["preview", "publish"]) {
   const result = await mock.run(action);
   assert.equal(result.outcome, "review");
   assert.equal(result.posted, false);
  }
  assert.equal(mock.writes.length, 0);
  assert.equal(mock.saved(), undefined);
 }
});

test("requires an independently readable empty reply edge before preview or publication", async () => {
	for (const options of [
		{ replyEdge: {} },
		{ replyEdge: { data: null } },
		{ replyEdge: { data: {} } },
		{ replyEdge: { data: [{ id: replyId }] } },
		{ replyEdge: { data: [], paging: { next: "https://graph.facebook.com/v25.0/" + commentId + "/comments?after=x" } } },
		{ replyReadFailure: true },
	]) {
		const mock = setup(options);
		for (const action of ["preview", "publish"]) {
			const result = await mock.run(action);
			assert.equal(result.outcome, "review");
			assert.equal(result.posted, false);
		}
		assert.equal(mock.writes.length, 0);
		assert.equal(mock.reserved(), false);
		assert.equal(mock.saved(), undefined);
	}
});



test("publishes a substantive answer to a supported product question", async () => {
 const mock = setup({found: {...comment, message: "Can they be wound to half way down and then stay there?"}});
 assert.equal((await mock.run()).outcome, "published");
 assert.match(mock.writes[0], /set fixing heights/);
});

test("upgrades only a verified Page routing acknowledgement", async () => {
 const found = {...comment, comment_count: 1};
 const ack = {id: "99", from: {id: pageId}, message: "Thanks! Please check Messenger to continue."};
 const mock = setup({found, replyEdge: {data: [ack]}});
 assert.equal((await mock.run()).outcome, "published");
 for (const row of [{...ack, from: null}, {...ack, from: {id:"1234"}}, {...ack, message:"Here is your answer"}]) {
  const blocked = setup({found, replyEdge: {data:[row]}});
  assert.equal((await blocked.run()).outcome, "review");
  assert.equal(blocked.reserved(), false);
 }
});

test("same-count replacement with a substantive staff answer refuses before reservation", async () => {
 const found = {...comment, comment_count: 1};
 const ack = {id: "99", from: {id: pageId}, message: "Thanks! Please check Messenger to continue."};
 const mock = setup({found, replyEdge: {data:[ack]}, finalReplyEdge: {data:[{...ack, id:"100", message:"Your price is available here."}]}});
 assert.equal((await mock.run()).outcome, "review");
 assert.equal(mock.reserved(), false);
 assert.equal(mock.writes.length, 0);
});
test("final reply verification fails closed before reservation for unknown, partial or unreadable threads", async () => {
 const found = {...comment, comment_count: 1};
 const ack = {id: "99", from: {id: pageId}, message: "Thanks! Please check Messenger to continue."};
 for (const options of [
  {finalReplyEdge: {data:[{...ack, from:null}]}},
  {finalReplyEdge: {data:[{...ack, id:undefined}]}},
  {finalReplyEdge: {data:[{...ack, id:"not-an-id"}]}},
  {finalReplyEdge: {data:[ack], paging:{next:"next"}}},
  {finalReplyEdge: {data:[]}},
  {finalReplyReadFailure:true},
 ]) {
  const mock=setup({found,replyEdge:{data:[ack]},...options});
  assert.equal((await mock.run()).outcome, "review");
  assert.equal(mock.reserved(), false);
  assert.equal(mock.writes.length, 0);
 }
});

test("withheld personal identity does not block verified non-personal public help", async () => {
 for (const from of [undefined,null]) {
  const mock=setup({found:{...comment,from}});
  const preview=await mock.run("preview");
  assert.equal(preview.outcome,"eligible");
  assert.equal(preview.author_identity,"unavailable");
  assert.equal(mock.writes.length,0);
  assert.equal((await mock.run()).outcome,"published");
  assert.equal(mock.writes.length,1);
 }
});
test("withheld identity still requires exact current membership, text, timestamp and top-level shape", async () => {
 const found={...comment,from:null};
 for(const latest of [
  {...found,id:"999"}, {...found,message:"Changed"}, {...found,created_time:"2020-01-01T00:00:00Z"},
  {...found,parent:{id:"123"}}, {...found,from:{id:pageId}}, {...found,can_comment:false}
 ]) {
  const mock=setup({found,latest});
  assert.equal((await mock.run("preview")).outcome,"review");
  assert.equal((await mock.run()).outcome,"review");
  assert.equal(mock.writes.length,0);
  assert.equal(mock.reserved(),false);
 }
});
test("withheld root identity never permits an unverified reply or wrong Page owner", async () => {
 const found={...comment,from:null};
 for(const options of [
  {owner:"999"},
  {found:{...found,comment_count:1},replyEdge:{data:[{id:"99",from:null,message:"Thanks! Please check Messenger to continue."}]}},
 ]) {
  const mock=setup({found,...options});
  assert.equal((await mock.run()).outcome,"review");
  assert.equal(mock.writes.length,0);
 }
});
test("Anja receives an accurate comparison when the post does not identify a system", async () => {
 const mock=setup({found:{...comment,from:null,message:"Can they be wound to half way down and then stay there?"},caption:"Free outdoor blind fabric samples"});
 assert.equal((await mock.run()).outcome,"published");
 assert.match(mock.writes[0],/Cable Guide and ZipGrip/);
 assert.match(mock.writes[0],/Straight Drop.*set fixing heights/);
});
