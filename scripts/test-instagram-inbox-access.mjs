import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectInstagramInboxAccess } from "../src/tools/instagram-inbox-access.ts";
import { createCommentReader } from "../src/tools/meta-comments.ts";
const page = "495035137016242",
	account = "act_123";
function fixture(edge, owner = true) {
	const calls = [];
	return {
		calls,
		get: async (path, params, token) => {
			calls.push({ path, params, token });
			if (path.endsWith("/promote_pages")) return { data: owner ? [{ id: page }] : [] };
			if (path === page)
				return {
					id: page,
					access_token: "SECRET",
					instagram_business_account: { id: "17841476056217175" },
				};
			if (path === page + "/conversations") return await edge();
			throw Error("unexpected");
		},
	};
}
test("unrelated Pages rejected before transport", async () => {
	let calls = 0;
	await assert.rejects(() =>
		inspectInstagramInboxAccess(
			async () => {
				calls++;
				return {};
			},
			account,
			"999",
		),
	);
	assert.equal(calls, 0);
});
test("unowned Page refused before token or inbox read", async () => {
	const f = fixture(() => ({ data: [] }), false);
	await assert.rejects(() => inspectInstagramInboxAccess(f.get, account, page));
	assert.equal(f.calls.length, 1);
});
test("empty inbox does not become customer coverage or automatic activation", async () => {
	const f = fixture(() => ({ data: [] }));
	const r = await inspectInstagramInboxAccess(f.get, account, page);
	assert.equal(r.inbox_read, "available");
	assert.equal(r.customer_message_coverage, "unverified");
	assert.equal(r.automatic_replies_enabled, false);
	assert(!JSON.stringify(r).includes("SECRET"));
	assert.deepEqual(f.calls[2].params, {
		platform: "instagram",
		fields: "id,updated_time",
		limit: 1,
	});
	assert.equal(f.calls[2].token, "SECRET");
});
test("API failures suppress secrets and remain unverified", async () => {
	const f = fixture(() => {
		throw Error("SECRET token");
	});
	const r = await inspectInstagramInboxAccess(f.get, account, page);
	assert.equal(r.inbox_read, "blocked_or_unavailable");
	assert(!JSON.stringify(r).includes("SECRET"));
});
test("malformed list remains unverified", async () => {
	const f = fixture(() => ({ data: {} }));
	assert.equal(
		(await inspectInstagramInboxAccess(f.get, account, page)).inbox_read,
		"unverified",
	);
});
test("conversation identifiers and paging URLs do not leak", async () => {
	const f = fixture(() => ({
		data: [{ id: "private-conversation" }],
		paging: { next: "https://example.test/?access_token=SECRET" },
	}));
	const r = await inspectInstagramInboxAccess(f.get, account, page);
	assert.equal(r.has_more, true);
	assert.equal(r.returned_conversation_count, 1);
	assert(!JSON.stringify(r).includes("private-conversation"));
	assert(!JSON.stringify(r).includes("SECRET"));
});

// Exercise the actual transport and inbox function together, not synthetic error-message parsing.
for (const [status, code, category] of [
	[403, 200, "permission_or_access"],
	[400, 190, "authentication"],
	[429, 4, "rate_limited"],
	[400, 100, "request_rejected"],
	[503, 2, "provider_unavailable"],
	[400, 999, "unclassified"],
]) {
	test(`safe diagnostic ${status}/${code} remains blocked with no secret disclosure`, async () => {
		const calls = [];
		const read = createCommentReader(
			() => ({ accessToken: "SECRET", adAccountId: account, apiVersion: "v27.0" }),
			async (url, init) => {
				calls.push(init.method);
				const path = new URL(url).pathname;
				const body = path.endsWith("/promote_pages")
					? { data: [{ id: page }] }
					: path.endsWith("/" + page)
						? {
								id: page,
								access_token: "SECRET",
								instagram_business_account: { id: "17841476056217175" },
							}
						: {
								error: {
									code,
									error_subcode: 123,
									message:
										"SECRET private-conversation https://private/?access_token=SECRET",
									fbtrace_id: "PRIVATE",
								},
							};
				return new Response(JSON.stringify(body), {
					status: path.endsWith("/conversations") ? status : 200,
				});
			},
		);
		const r = await inspectInstagramInboxAccess(read, account, page);
		assert.deepEqual(r.failure, {
			category,
			http_status: status,
			api_code: code,
			api_subcode: 123,
		});
		assert.equal(r.inbox_read, "blocked_or_unavailable");
		assert.equal(r.customer_message_coverage, "unverified");
		assert.equal(r.automatic_replies_enabled, false);
		assert.deepEqual(calls, ["GET", "GET", "GET"]);
		assert(!/SECRET|private-conversation|PRIVATE|access_token/.test(JSON.stringify(r)));
	});
}
test("arbitrary errors and forged error-shaped bodies cannot smuggle diagnostics", async () => {
	const f = fixture(() => {
		throw Object.assign(new Error("HTTP 403; code 200 SECRET"), {
			diagnostic: { http_status: 403, api_code: 200 },
		});
	});
	const r = await inspectInstagramInboxAccess(f.get, account, page);
	assert.deepEqual(r.failure, { category: "unclassified" });
	assert(!JSON.stringify(r).includes("SECRET"));
});
test("malformed Graph codes are discarded without parsing strings", async () => {
	const read = createCommentReader(
		() => ({ accessToken: "SECRET", adAccountId: account, apiVersion: "v27.0" }),
		async (url) => {
			const path = new URL(url).pathname;
			const body = path.endsWith("/promote_pages")
				? { data: [{ id: page }] }
				: path.endsWith("/" + page)
					? {
							id: page,
							access_token: "SECRET",
							instagram_business_account: { id: "17841476056217175" },
						}
					: { error: { code: "200 SECRET", error_subcode: -1 } };
			return new Response(JSON.stringify(body), {
				status: path.endsWith("/conversations") ? 400 : 200,
			});
		},
	);
	const r = await inspectInstagramInboxAccess(read, account, page);
	assert.deepEqual(r.failure, { category: "unclassified", http_status: 400 });
	assert(!JSON.stringify(r).includes("SECRET"));
});
