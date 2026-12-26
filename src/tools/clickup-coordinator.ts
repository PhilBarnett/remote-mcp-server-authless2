import { z } from "zod";
import { composePortfolioSnapshot } from "./portfolio-snapshot.mjs";

const taskId = z.enum(["14ym01uvycx", "14ym01ujz0n", "14ym01uz18p", "14ym01uz18n", "14ym01uz18q", "14ym01ukupm", "14ym01v0mg7", "14ym01uz1g4", "14ym01v2a7x", "14ym01ure5x", "14ym01ukufq", "14ym01uedtu", "14ym01urjt9"]);
const originalId = z.enum(["14ym01uvycx", "14ym01ujz0n", "14ym01uz18p"]);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,100}$/);
const confirmation = z.literal("CONFIRM CLICKUP COORDINATOR REPORT");
const resource = z.object({ kind: z.enum(["panel", "portfolio", "task"]), task_id: originalId.optional() }).strict();
const edits = z.array(z.object({ find: z.string().min(1).max(10000), replace: z.string().min(1).max(16000) }).strict()).min(1).max(8);
const actions = {
	snapshot: z.object({ action: z.literal("snapshot"), scope: z.enum(["portfolio", "heartbeat"]), include_related: z.boolean().optional() }).strict(),
	task: z.object({ action: z.literal("task"), task_id: taskId }).strict(),
	read_report: z.object({ action: z.literal("read_report"), resource }).strict(),
	preview_report: z.object({ action: z.literal("preview_report"), resource, expected_sha256: hash, edits }).strict(),
	apply_report: z.object({ action: z.literal("apply_report"), plan_sha256: hash, request_id: requestId, confirmation }).strict(),
	evidence: z.object({ action: z.literal("evidence"), task_id: originalId, request_id: requestId, confirmation, comment_text: z.string().min(1).max(24000) }).strict(),
};

// One discoverable tool; action-specific parsing still rejects unrelated fields.
export const clickupCoordinatorSchema = z.object({
	action: z.enum(["snapshot", "task", "read_report", "preview_report", "apply_report", "evidence"]),
	scope: z.enum(["portfolio", "heartbeat"]).optional(),
	include_related: z.boolean().optional(), task_id: taskId.optional(), resource: resource.optional(),
	expected_sha256: hash.optional(), edits: edits.optional(), plan_sha256: hash.optional(),
	request_id: requestId.optional(), confirmation: confirmation.optional(), comment_text: z.string().min(1).max(24000).optional(),
}).strict();

export type ClickUpCoordinatorEnv = {
	CLICKUP_COORDINATOR?: { execute(input: unknown): Promise<unknown> };
};

export async function runClickUpCoordinator(input: unknown, bindings: ClickUpCoordinatorEnv) {
	const parsed = clickupCoordinatorSchema.parse(input);
	const request = actions[parsed.action].parse(parsed);
	if (!bindings.CLICKUP_COORDINATOR) throw new Error("Private ClickUp coordinator service is unavailable; no API request was made.");
	try {
		if (request.action === "snapshot" && request.scope === "portfolio") {
			return await composePortfolioSnapshot(bindings.CLICKUP_COORDINATOR, request.include_related === true);
		}
		return await bindings.CLICKUP_COORDINATOR.execute(request);
	}
	catch { throw new Error("Private ClickUp coordinator service call failed; reconcile any reserved write before retrying."); }
}
