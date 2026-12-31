// Phil explicitly approved this one recovery on 31 December 2026.
// The original runtime rejected redirect:error before network I/O; its pending
// reservation remains intact. No other uncertain publication gains retry rights.
export function isApprovedFacebookReplyRecovery(
	input: { action: string; page_id?: string; post_id?: string; comment_id?: string },
	now = Date.now(),
): boolean {
	return input.action === "publish" &&
		input.page_id === "495035137016242" &&
		input.post_id === "495035137016242_122200218308604315" &&
		input.comment_id === "122200218308604315_1601196775364557" &&
		now >= Date.parse("2026-12-31T00:00:00Z") &&
		now <= Date.parse("2027-01-02T11:10:24Z");
}
