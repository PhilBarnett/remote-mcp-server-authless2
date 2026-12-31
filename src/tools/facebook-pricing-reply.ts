import { z } from "zod";
import { createCommentReader } from "./meta-comments";
import { publicAnswer } from "./facebook-public-answer";

const graphId = z.string().regex(/^\d{1,30}(?:_\d{1,30})?$/);
const pageId = z.enum(["495035137016242", "1383784325241628"]);
const target = { page_id: pageId, post_id: graphId, comment_id: graphId };

export const facebookPricingReplySchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("status") }).strict(),
	z.object({ action: z.literal("preview"), ...target }).strict(),
	z.object({ action: z.literal("publish"), ...target }).strict(),
]);

type Input = z.infer<typeof facebookPricingReplySchema>;
type Config = ReturnType<Parameters<typeof createCommentReader>[0]>;
type Ledger = { reserve(): Promise<boolean>; save(replyId: string): Promise<void> };
type Result = Record<string, unknown>;

function skip(reason: string): Result {
	return { outcome: "review", review_category: "staff", posted: false, reason };
}

export async function runFacebookPricingReply(
	input: Input,
	config: Config,
	commentToken: string | undefined,
	ledger: Ledger | undefined,
	fetcher: typeof fetch = fetch,
): Promise<Result> {
	if (!commentToken) return skip("Dedicated Meta comments credential is missing.");
	const social = createCommentReader(() => ({ ...config, accessToken: commentToken }), fetcher);
	const permissions = await social("me/permissions", { fields: "permission,status", limit: 100 });
	const granted = Array.isArray(permissions.data) && permissions.data.some(
		(row: { permission?: string; status?: string }) =>
			row.permission === "pages_manage_engagement" && row.status === "granted",
	);
	if (input.action === "status") return { publish_permission_reported: granted, posted: false };
	if (input.action === "publish" && (!granted || !ledger))
		return skip("Facebook publishing permission or the reply ledger is unavailable.");

	const page = await social(input.page_id, { fields: "id,access_token" });
	if (page.id !== input.page_id || typeof page.access_token !== "string" || !page.access_token)
		return skip("Meta did not return a token for the selected Page.");
	const pageToken: string = page.access_token;
	const post = await social(input.post_id, { fields: "id,from{id},permalink_url" }, pageToken);
	if (post.id !== input.post_id || post.from?.id !== input.page_id)
		return skip("The selected Page could not be verified as the post author.");

	// A supplied comment ID alone cannot establish membership. Meta video and post
	// objects can use different IDs, so use the verified parent object's comments edge.
	let after: string | undefined;
	let comment;
	for (let batch = 0; batch < 3; batch++) {
		const edge = await social(input.post_id + "/comments", {
			fields: "id,message,created_time,comment_count,can_comment,from{id},parent{id},permalink_url",
			filter: "toplevel", order: "reverse_chronological", limit: 50, after,
		}, pageToken);
		if (!Array.isArray(edge.data)) return skip("Meta returned an unrecognised comments list.");
		comment = edge.data.find((row: { id?: string }) => row.id === input.comment_id);
		const next = edge.paging?.next && edge.paging?.cursors?.after;
		if (comment || typeof next !== "string" || !/^[A-Za-z0-9_+=/.-]{1,2048}$/.test(next) || next === after) break;
		after = next;
	}
	if (!comment || comment.parent)
		return skip("The supplied comment was not found as a top-level comment on the verified Page post.");
	// Generic public facts/links need verified comment membership, not a
	// customer's personal identity. Reject any positively identified Page author
	// or malformed identity, and independently verify the exact current node.
	const validPublicAuthor = (from: { id?: unknown } | null | undefined) =>
		from == null || (typeof from.id === "string" && /^\d{1,30}$/.test(from.id) && from.id !== input.page_id);
	if (!validPublicAuthor(comment.from))
		return skip("The comment is Page-authored or has a malformed author identity.");
	const node = await social(input.comment_id, {
		fields: "id,from{id},parent{id},message,created_time,comment_count,can_comment",
	}, pageToken);
	if (node.id !== comment.id || node.parent || node.message !== comment.message ||
		Date.parse(node.created_time) !== Date.parse(comment.created_time) ||
		node.comment_count !== comment.comment_count || node.can_comment !== true ||
		!validPublicAuthor(node.from) ||
		(comment.from?.id && node.from?.id && comment.from.id !== node.from.id))
		return skip("The current top-level comment could not be independently verified.");
	const authorIdentity = node.from?.id || comment.from?.id ? "verified" : "unavailable";
	const age = Date.now() - Date.parse(comment.created_time);
	if (!Number.isFinite(age) || age < 0 || age > 72 * 60 * 60 * 1000)
		return skip("Only comments from the past 72 hours are eligible for automatic replies.");
	if (!Number.isInteger(comment.comment_count) || comment.comment_count < 0 || comment.can_comment !== true)
		return skip("The comment already has replies or Meta did not confirm that it can be answered.");
	if (typeof comment.message !== "string") return skip("Comment text is unavailable.");

	// Permit a substantive answer after only our verified routing acknowledgement.
	// Never duplicate an answer, a customer reply, an unknown author or a partial edge.
	const routingAcknowledgements = new Set([
		"Thanks! Please check Messenger to continue.",
	]);
	try {
		const replies = await social(input.comment_id + "/comments", { fields: "id,from{id},message", limit: 50 }, pageToken);
		if (!Array.isArray(replies.data) || replies.paging?.next ||
			replies.data.length !== comment.comment_count ||
			replies.data.some((row: { from?: { id?: string }; message?: string }) =>
				row.from?.id !== input.page_id || !routingAcknowledgements.has(row.message ?? "")))
			return skip("The thread contains a response or cannot be independently verified; staff review required.");
	} catch {
		return skip("The reply thread could not be read; review before replying.");
	}

	// Facebook Page posts expose message and videos expose description.
	const contentField = post.permalink_url?.includes("/reel/") && !input.post_id.includes("_")
		? "description" : "message";
	const content = await social(input.post_id, { fields: contentField }, pageToken);
	const caption = content[contentField];
	const answer = publicAnswer(comment.message, typeof caption === "string" ? caption : "");
	if (!answer) return skip("This product question is uncertain, unsupported, or needs staff review.");
	const message = answer.message;
	if (input.action === "preview") return { outcome: "eligible", posted: false, answer_kind: answer.kind, author_identity: authorIdentity, message, publish_permission_reported: granted };

	// Recheck immediately before claiming the write. Reservation is atomic across Worker
	// isolates, including calls addressing the same parent via different post identifiers.
	const latest = await social(input.comment_id, { fields: "id,message,comment_count,can_comment,from{id},parent{id}" }, pageToken);
	if (latest.id !== input.comment_id || latest.message !== comment.message ||
		latest.comment_count !== comment.comment_count || latest.can_comment !== true || latest.parent ||
		!validPublicAuthor(latest.from) || (comment.from?.id && latest.from?.id && comment.from.id !== latest.from.id))
		return skip("The comment changed or received a reply before publication.");
	// A same-count replacement can hide a new staff answer. Re-read immediately
	// before reservation; never publish over a changed or unverifiable thread.
	try {
		const currentReplies = await social(input.comment_id + "/comments", { fields: "id,from{id},message", limit: 50 }, pageToken);
		if (!Array.isArray(currentReplies.data) || currentReplies.paging?.next ||
			currentReplies.data.length !== comment.comment_count ||
			currentReplies.data.some((row: { id?: string; from?: { id?: string }; message?: string }) =>
				typeof row.id !== "string" || !graphId.safeParse(row.id).success ||
				row.from?.id !== input.page_id || !routingAcknowledgements.has(row.message ?? "")))
			return skip("The reply thread changed or could not be independently verified immediately before publication.");
	} catch {
		return skip("The reply thread could not be independently rechecked; review before replying.");
	}
	if (!await ledger!.reserve())
		return { outcome: "already_attempted", posted: false, reason: "Inspect the existing thread before any manual retry." };

	const url = new URL("https://graph.facebook.com/" + config.apiVersion + "/" + input.comment_id + "/comments");
	let replyId: string;
	try {
		const response = await fetcher(url, {
			method: "POST",
			redirect: "manual",
			headers: { Authorization: "Bearer " + pageToken, Accept: "application/json" },
			body: new URLSearchParams({ message }),
			signal: AbortSignal.timeout(15000),
		});
		// Do not follow redirects with the Page credential. Manual mode is supported
		// by the deployed compatibility date; redirect:error is not.
		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel();
			return { outcome: "unconfirmed", posted: null, failure_stage: "redirect_response", http_status: response.status };
		}
		const result = await response.json() as { id?: unknown; error?: { code?: unknown } };
		if (!response.ok || result.error || typeof result.id !== "string" || !graphId.safeParse(result.id).success)
			return { outcome: "unconfirmed", posted: null, meta_code: Number.isInteger(result.error?.code) ? result.error?.code : null };
		replyId = result.id;
	} catch (error) {
		const kind = error instanceof Error && ["TypeError", "SyntaxError", "AbortError", "TimeoutError"].includes(error.name)
			? error.name : "unclassified";
		return { outcome: "unconfirmed", posted: null, failure_stage: "transport_or_response", error_kind: kind };
	}
	try {
		await ledger!.save(replyId);
		const reply = await social(replyId, { fields: "id,from{id},parent{id},message,permalink_url" }, pageToken);
		const verified = reply.id === replyId && reply.from?.id === input.page_id &&
			reply.parent?.id === input.comment_id && reply.message === message;
		return { outcome: verified ? "published" : "unconfirmed", posted: true, answer_kind: answer.kind, author_identity: authorIdentity, reply_id: replyId, permalink: verified ? reply.permalink_url ?? null : null };
	} catch {
		return { outcome: "unconfirmed", posted: true, reply_id: replyId };
	}
}

