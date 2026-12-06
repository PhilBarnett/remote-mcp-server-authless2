/**
 * Read-only Instagram messaging access probe. No message contents or tokens leave
 * this function. A successful empty edge is not proof of customer DM coverage.
 */
type Get = (path: string, params?: Record<string, string | number | undefined>, token?: string) => Promise<Record<string, any>>;
const allowedPages = new Set(["495035137016242", "1383784325241628"]);
export async function inspectInstagramInboxAccess(get: Get, adAccountId: string, pageId: string) {
 if (!allowedPages.has(pageId) || !/^act_\d+$/.test(adAccountId)) throw new Error("Unsupported messaging account.");
 let owned = false;
 let after: string | undefined;
 const seen = new Set<string>();
 for (let i = 0; i < 10; i++) {
  const body = await get(adAccountId + "/promote_pages", { fields: "id", limit: 100, after });
  if (!Array.isArray(body.data)) throw new Error("Page ownership response unavailable.");
  if (body.data.some((p: any) => String(p?.id) === pageId)) { owned = true; break; }
  const next = body.paging?.cursors?.after;
  if (!body.paging?.next || typeof next !== "string" || !/^[A-Za-z0-9_+=/.-]{1,2048}$/.test(next) || seen.has(next)) break;
  seen.add(next); after = next;
 }
 if (!owned) throw new Error("Selected Page ownership was not verified.");
 const page = await get(pageId, { fields: "id,access_token,instagram_business_account{id,username}" });
 const igId = String(page.instagram_business_account?.id ?? "");
 if (String(page.id) !== pageId || !/^\d+$/.test(igId) || typeof page.access_token !== "string" || !page.access_token) throw new Error("Linked Instagram identity or existing Page token unavailable.");
 const base = { read_only: true, writes_performed: false, page_id: pageId, instagram_account_id: igId, automatic_replies_enabled: false };
 try {
  const body = await get(pageId + "/conversations", { platform: "instagram", fields: "id,updated_time", limit: 1 }, page.access_token);
  if (!Array.isArray(body.data) || body.data.length > 1 || body.data.some((r: any) => !r || typeof r !== "object" || typeof r.id !== "string")) {
   return { ...base, inbox_read: "unverified", reason: "Unexpected conversation-list response.", customer_message_coverage: "unverified" };
  }
  return { ...base, inbox_read: "available", returned_conversation_count: body.data.length, has_more: Boolean(body.paging?.next), customer_message_coverage: "unverified", note: "Only conversation metadata was probed. Empty data does not prove inbox coverage. History reading, webhook intake, sender identity, response-window checks and guarded sending still require implementation and live verification." };
 } catch {
  return { ...base, inbox_read: "blocked_or_unavailable", customer_message_coverage: "unverified", reason: "Existing credentials could not read Instagram conversations. Check messaging permission and app access level; no permissions were changed." };
 }
}
