import assert from "node:assert/strict";
import { build } from "esbuild";
import { builtinModules } from "node:module";
import * as runtime from "miniflare";

const bundle = await build({
	entryPoints: ["src/index.ts"], bundle: true, write: false, format: "esm",
	platform: "browser", conditions: ["workerd", "worker", "browser"],
	external: ["cloudflare:*", "node:*"],
	banner: { js: 'import { createRequire as createNodeRequire } from "node:module"; const require = createNodeRequire("/worker.js");' },
	plugins: [{ name: "node-builtins", setup(builder) {
		builder.onResolve({ filter: /^[a-z_][a-z0-9_]*(?:\/.*)?$/ }, args =>
			builtinModules.includes(args.path) ? { path: "node:" + args.path, external: true } : undefined);
	} }],
});
const calls = [];
let scenario = "normal";
const credentials = {
	WC_SITE: "https://online.blindmotion.com.au", WC_CONSUMER_KEY: "fixture-key",
	WC_CONSUMER_SECRET: "fixture-secret", EQUINOX_WP_USERNAME: "fixture-trade",
	EQUINOX_WP_APPLICATION_PASSWORD: "fixture-password",
};
const fixtureOrder = {
	id: 123, date_created_gmt: "2026-12-01T00:15:00", date_paid_gmt: "2026-12-01T00:16:00",
	status: "processing", currency: "AUD", total: "199.00", shipping_total: "0.00", discount_total: "10.00",
	customer_id: 7788, billing: { email: "PRIVATE@example.test", first_name: "PRIVATE" },
	shipping: { address_1: "PRIVATE" }, customer_note: "PRIVATE",
	meta_data: [{ key: "_wc_order_attribution_session_entry", value: "https://example.test/PRIVATE" }],
	refunds: [{ id: 3, reason: "PRIVATE", total: "-2.00" }],
	line_items: [{ product_id: 1298, variation_id: 0, name: "PRIVATE", quantity: 1, subtotal: "209.00", total: "199.00", meta_data: [{ key: "Name", value: "PRIVATE" }] }],
};
const legacyOptions = bindings => ({
	workers: [{
		name: "caller", modules: true, compatibilityDate: "2026-07-02",
		serviceBindings: { READS: { name: "business", entrypoint: "CoordinatorBusinessReads" } },
		script: `export default {async fetch(request, env) {
			const {method, input} = await request.json();
			try { return Response.json(await env.READS[method](input)); }
			catch (error) { return Response.json({error: error.message}, {status: 400}); }
		}}`,
	}, {
		name: "business", modules: true, script: bundle.outputFiles[0].text,
		compatibilityDate: "2026-07-02", compatibilityFlags: ["nodejs_compat"],
		kvNamespaces: ["OAUTH_KV"], bindings,
		outboundService: async request => {
			const url = new URL(request.url);
			calls.push({ url: url.toString(), method: request.method });
			assert.equal(request.method, "GET");
			const equinox = url.origin === "https://equinoxwholesaleblinds.com.au";
			assert.ok(equinox || url.origin === "https://online.blindmotion.com.au");
			assert.ok(["/wp-json/wc/v3/products", "/wp-json/wc/v3/orders"].includes(url.pathname));
			assert.equal(request.headers.get("Authorization"), "Basic " + Buffer.from(
				equinox ? "fixture-trade:fixture-password" : "fixture-key:fixture-secret",
			).toString("base64"));
			if (scenario === "quota") return new Response("PRIVATE fixture-secret", { status: 429 });
			if (scenario === "redirect") return new Response(null, { status: 302, headers: { Location: "https://untrusted.example/" } });
			if (scenario === "malformed") return Response.json({ unexpected: "PRIVATE" });
			if (scenario === "malformed_records") return Response.json([{ id: -1, name: "PRIVATE" }]);
			const page = Number(url.searchParams.get("page"));
			const records = url.pathname.endsWith("orders") ? [fixtureOrder] : [{
				id: (equinox ? 20 : 10) + page, name: "Product " + page, status: "publish", price: "199.00",
				secret: "PRIVATE", meta_data: [{ key: "PRIVATE", value: "PRIVATE" }],
			}];
			const headers = scenario === "unknown_pages" ? {} : { "X-WP-Total": "2", "X-WP-TotalPages": "2" };
			return Response.json(records, { headers });
		},
	}],
});
const options = bindings => runtime.convertV4MiniflareOptions
	? runtime.convertV4MiniflareOptions(legacyOptions(bindings)) : legacyOptions(bindings);
const mf = new runtime.Miniflare(options(credentials));
let checks = 0;
const call = async (method, input) => {
	const response = await mf.dispatchFetch("http://caller.test/", {
		method: "POST", body: JSON.stringify({ method, input }),
	});
	return { status: response.status, result: await response.json() };
};
const product = { site: "blindmotion", limit: 1 };
const orders = { start_date: "2026-12-01", end_date: "2026-12-01", limit: 1 };
try {
	let r = await call("products", product);
	assert.equal(r.result.state, "read");
	assert.equal(r.result.records[0].id, 11);
	assert.equal(r.result.pagination.hasMore, true);
	assert.equal(r.result.query.status, "publish");
	assert.ok(Number.isFinite(Date.parse(r.result.checkedAt)));
	assert.ok(!JSON.stringify(r.result).includes("PRIVATE")); checks++;
	r = await call("products", { ...product, page: 2 });
	assert.equal(r.result.records[0].id, 12);
	assert.equal(r.result.pagination.hasMore, false); checks++;
	r = await call("products", { ...product, site: "equinox" });
	assert.equal(r.result.records[0].id, 21); checks++;
	r = await call("orders", orders);
	assert.equal(r.result.records[0].id, 123);
	assert.equal(r.result.records[0].date_created_utc, "2026-12-01T00:15:00Z");
	assert.equal(r.result.records[0].date_paid_gmt, "2026-12-01T00:16:00");
	assert.deepEqual(r.result.records[0].refunds, [{ total: "-2.00" }]);
	assert.ok(!JSON.stringify(r.result).includes("PRIVATE"));
	assert.ok(!JSON.stringify(r.result).includes("customer_id"));
	const query = new URL(calls.at(-1).url).searchParams;
	assert.equal(query.get("after"), "2026-11-30T13:00:00.000Z");
	assert.equal(query.get("before"), "2026-12-01T12:59:59.000Z");
	assert.equal(query.get("dates_are_gmt"), "1"); checks++;
	for (const [method, input] of [
		["products", { ...product, site: "untrusted" }],
		["products", { ...product, page: 0 }],
		["products", { ...product, limit: 101 }],
		["products", { ...product, url: "https://untrusted.example" }],
		["orders", { ...orders, site: "equinox" }],
		["orders", { ...orders, start_date: "2026-12-02" }],
		["orders", { ...orders, start_date: "2026-02-30" }],
		["orders", { ...orders, path: "/customers" }],
		["delete", orders], ["apply", product],
	]) {
		const count = calls.length;
		assert.equal((await call(method, input)).status, 400);
		assert.equal(calls.length, count); checks++;
	}
	scenario = "quota";
	r = await call("orders", orders);
	assert.deepEqual(r.result, { schema: 1, state: "blocked", owner: "ChatGPT Work", condition: "source_http_429" }); checks++;
	scenario = "redirect";
	let count = calls.length;
	r = await call("products", product);
	assert.equal(r.result.condition, "source_http_302");
	assert.equal(calls.length, count + 1); checks++;
	count = calls.length;
	r = await call("products", { ...product, site: "equinox" });
	assert.equal(r.result.state, "blocked");
	assert.equal(calls.length, count + 1); checks++;
	scenario = "malformed";
	assert.equal((await call("orders", orders)).result.condition, "source_unavailable"); checks++;
	scenario = "malformed_records";
	assert.equal((await call("orders", orders)).result.condition, "source_unavailable"); checks++;
	assert.equal((await call("products", product)).result.condition, "source_unavailable"); checks++;
	scenario = "unknown_pages";
	r = await call("products", product);
	assert.deepEqual(r.result.pagination, { page: 1, total: null, totalPages: null, hasMore: null }); checks++;
	scenario = "normal";
	await mf.setOptions(options({ ...credentials, EQUINOX_WP_APPLICATION_PASSWORD: "" }));
	count = calls.length;
	assert.equal((await call("products", { ...product, site: "equinox" })).result.condition, "source_unavailable");
	assert.equal(calls.length, count); checks++;
	await mf.setOptions(options({ ...credentials, WC_SITE: "https://untrusted.example" }));
	count = calls.length;
	assert.equal((await call("orders", orders)).result.condition, "source_unavailable");
	assert.equal(calls.length, count); checks++;
	console.log(`PASS ${checks} native service-binding checks. External source transports are fixtures.`);
} finally { await mf.dispose(); }
