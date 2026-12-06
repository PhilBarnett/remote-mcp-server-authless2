/**
 * Read-only Instagram messaging access probe. No message contents or tokens leave
 * this function. A successful empty edge is not proof of customer DM coverage.
 */
import { CommentReadError } from "./meta-comments.ts";
type Get = (
	path: string,
	params?: Record<string, string | number | undefined>,
	token?: string,
) => Promise<Record<string, any>>;
function safeFailure(error: unknown) {
	const d = error instanceof CommentReadError ? error.diagnostic : undefined;
	const integer = (n: unknown, max: number) =>
		Number.isSafeInteger(n) && Number(n) >= 0 && Number(n) <= max ? Number(n) : undefined;
	const status = integer(d?.http_status, 599),
		code = integer(d?.api_code, 1_000_000_000),
		subcode = integer(d?.api_subcode, 1_000_000_000);
	const category =
		code === 190
			? "authentication"
			: status === 429 || [4, 17, 32, 613, 80006].includes(code ?? -1)
				? "rate_limited"
				: [10, 200].includes(code ?? -1)
					? "permission_or_access"
					: code === 100
						? "request_rejected"
						: status !== undefined && status >= 500
							? "provider_unavailable"
							: "unclassified";
	return {
		category,
		...(status !== undefined && status >= 100 ? { http_status: status } : {}),
		...(code !== undefined ? { api_code: code } : {}),
		...(subcode !== undefined ? { api_subcode: subcode } : {}),
	};
}
const allowedPages = new Set(["495035137016242", "1383784325241628"]);
export async function inspectInstagramInboxAccess(get: Get, adAccountId: string, pageId: string) {
	if (!allowedPages.has(pageId) || !/^act_\d+$/.test(adAccountId))
		throw new Error("Unsupported messaging account.");
	let owned = false;
	let after: string | undefined;
	const seen = new Set<string>();
	for (let i = 0; i < 10; i++) {
		const body = await get(adAccountId + "/promote_pages", { fields: "id", limit: 100, after });
		if (!Array.isArray(body.data)) throw new Error("Page ownership response unavailable.");
		if (body.data.some((p: any) => String(p?.id) === pageId)) {
			owned = true;
			break;
		}
		const next = body.paging?.cursors?.after;
		if (
			!body.paging?.next ||
			typeof next !== "string" ||
			!/^[A-Za-z0-9_+=/.-]{1,2048}$/.test(next) ||
			seen.has(next)
		)
			break;
		seen.add(next);
		after = next;
	}
	if (!owned) throw new Error("Selected Page ownership was not verified.");
	const page = await get(pageId, {
		fields: "id,access_token,instagram_business_account{id,username}",
	});
	const igId = String(page.instagram_business_account?.id ?? "");
	if (
		String(page.id) !== pageId ||
		!/^\d+$/.test(igId) ||
		typeof page.access_token !== "string" ||
		!page.access_token
	)
		throw new Error("Linked Instagram identity or existing Page token unavailable.");
	const base = {
		read_only: true,
		writes_performed: false,
		page_id: pageId,
		instagram_account_id: igId,
		automatic_replies_enabled: false,
	};
	try {
		const body = await get(
			pageId + "/conversations",
			{ platform: "instagram", fields: "id,updated_time", limit: 1 },
			page.access_token,
		);
		if (
			!Array.isArray(body.data) ||
			body.data.length > 1 ||
			body.data.some((r: any) => !r || typeof r !== "object" || typeof r.id !== "string")
		) {
			return {
				...base,
				inbox_read: "unverified",
				reason: "Unexpected conversation-list response.",
				customer_message_coverage: "unverified",
			};
		}
		return {
			...base,
			inbox_read: "available",
			returned_conversation_count: body.data.length,
			has_more: Boolean(body.paging?.next),
			customer_message_coverage: "unverified",
			note: "Only conversation metadata was probed. Empty data does not prove inbox coverage. History reading, webhook intake, sender identity, response-window checks and guarded sending still require implementation and live verification.",
		};
	} catch (error) {
		return {
			...base,
			inbox_read: "blocked_or_unavailable",
			customer_message_coverage: "unverified",
			failure: safeFailure(error),
			reason: "Instagram conversation read failed. Safe error categories are diagnostic hints, not proof of missing consent; no permissions were changed.",
		};
	}
}
