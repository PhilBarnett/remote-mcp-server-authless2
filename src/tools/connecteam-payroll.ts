// Dedicated, fixed-host, GET-only payroll reader. Never return upstream payloads.
const origin = "https://api.connecteam.com";
const bodyLimit = 2_000_000;
const resultLimit = 500_000;
const pageSize = 100;
const dayMs = 86_400_000;

export type ConnecteamPayrollEnv = {
	CONNECTEAM_PAYROLL_API_KEY?: string;
	CONNECTEAM_PAYROLL_CLOCK_ID?: string;
};
export type ConnecteamPayrollInput = {
	action: "status" | "period";
	start_date?: string;
	end_date?: string;
};

type JsonRecord = Record<string, unknown>;
type Fetcher = (input: string, init: RequestInit) => Promise<Response>;
const fail = (message: string): never => { throw new Error(message); };
function object(value: unknown): JsonRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return fail("Unexpected Connecteam response object.");
	return value as JsonRecord;
}
function array(value: unknown, max = 10_000): unknown[] {
	if (!Array.isArray(value) || value.length > max) return fail("Unexpected or oversized Connecteam response array.");
	return value;
}
function integer(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return fail("Invalid Connecteam identifier.");
	return value;
}
function hours(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 48) return fail("Invalid Connecteam daily hours.");
	return value;
}
function label(value: unknown): string | null {
	return typeof value === "string" && value.length <= 200 ? value : null;
}
function flag(value: unknown): boolean | null { return typeof value === "boolean" ? value : null; }
function dateMs(value: unknown): number {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return fail("Dates must use YYYY-MM-DD.");
	const ms = Date.parse(`${value}T00:00:00Z`);
	if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) return fail("Invalid calendar date.");
	return ms;
}
function timePoint(value: unknown) {
	if (value == null) return null;
	const point = object(value);
	if (typeof point.timestamp !== "number" || !Number.isSafeInteger(point.timestamp) || point.timestamp < 0 || point.timestamp > 4_102_444_800) return fail("Invalid Connecteam Unix timestamp.");
	return { timestamp: point.timestamp, timezone: label(point.timezone), source_type: point.source == null ? null : label(object(point.source).type) };
}
function timing(item: JsonRecord) {
	return { start: timePoint(item.start), end: timePoint(item.end) };
}
function activity(value: unknown) {
	const item = object(value);
	return { id: label(item.id), ...timing(item), auto_clock_out: flag(item.isAutoClockOut), job_id: label(item.jobId) };
}
function timeOff(value: unknown) {
	const item = object(value);
	// Only known payroll-relevant scalar fields; no employee/manager notes or policy metadata.
	return { id: label(item.id), policy_type_id: label(item.policyTypeId), ...timing(item),
		date: label(item.date), start_date: label(item.startDate), end_date: label(item.endDate),
		hours: typeof item.hours === "number" ? hours(item.hours) : null };
}
function groupByUser(values: unknown[]) {
	const map = new Map<number, JsonRecord>();
	for (const value of values) {
		const item = object(value);
		const id = integer(item.userId);
		if (map.has(id)) return fail("Duplicate user in Connecteam response; cannot reconcile safely.");
		map.set(id, item);
	}
	return map;
}
async function boundedJson(response: Response): Promise<JsonRecord> {
	if (!response.body) return fail("Connecteam returned no response body.");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let size = 0;
	let text = "";
	try {
		while (true) {
			const part = await reader.read();
			if (part.done) break;
			size += part.value.byteLength;
			if (size > bodyLimit) { await reader.cancel(); return fail("Connecteam response too large; use a shorter date range."); }
			text += decoder.decode(part.value, { stream: true });
		}
		text += decoder.decode();
		return object(JSON.parse(text));
	} catch { return fail("Connecteam response was invalid, incomplete or oversized; no payroll data returned."); }
	finally { reader.releaseLock(); }
}
async function get(fetcher: Fetcher, key: string, endpoint: string, query: Record<string, string> = {}) {
	const url = new URL(endpoint, origin);
	if (url.origin !== origin) return fail("Unexpected Connecteam host.");
	for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
	let response: Response;
	try {
		response = await fetcher(url.toString(), { method: "GET", redirect: "manual", signal: AbortSignal.timeout(20_000),
			headers: { "X-API-KEY": key, Accept: "application/json" } });
	} catch { return fail("Connecteam request failed or timed out; check connection and retry read only."); }
	// Reject every redirect without following it or exposing the Location header.
	// Manual mode also supports older Worker compatibility dates.
	if (response.status >= 300 && response.status < 400) return fail("Connecteam returned an unexpected redirect; no redirect was followed.");
	if (!response.ok) {
		// Do not expose upstream error text, headers, URL, employee data or credentials.
		return fail(`Connecteam read failed (HTTP ${response.status}). Check the configured credential and clock.`);
	}
	const result = await boundedJson(response);
	return { data: object(result.data), paging: result.paging };
}
async function getRoster(fetcher: Fetcher, key: string) {
	let offset = 0;
	const roster = new Map<number, JsonRecord>();
	let expectedTotal: number | null = null;
	for (let page = 0; page < 10; page++) {
		const result = await get(fetcher, key, "/users/v1/users", { limit: String(pageSize), offset: String(offset), userStatus: "all" });
		const users = array(result.data.users, pageSize);
		const paging = object(result.paging);
		const total = paging.total;
		const next = paging.offset;
		if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 || total > 1000 ||
			typeof next !== "number" || !Number.isSafeInteger(next) || next !== offset + users.length || next > total ||
			(expectedTotal !== null && expectedTotal !== total)) return fail("Connecteam roster paging was inconsistent; retry read only.");
		expectedTotal = total;
		for (const value of users) {
			const item = object(value);
			const id = integer(item.userId);
			if (roster.has(id)) return fail("Connecteam roster paging duplicated a user; retry read only.");
			roster.set(id, item);
		}
		if (next === total) return roster;
		if (!users.length) return fail("Connecteam roster paging stopped before completion.");
		offset = next;
	}
	return fail("Connecteam roster exceeded the bounded read; no partial payroll data returned.");
}
function userIdentity(userId: number, roster: Map<number, JsonRecord>) {
	const person = roster.get(userId);
	if (!person) return { user_id: userId, first_name: null, last_name: null, is_archived: null, roster_matched: false };
	return { user_id: userId, first_name: label(person.firstName), last_name: label(person.lastName), is_archived: flag(person.isArchived), roster_matched: true };
}
function daily(value: unknown, start: number, end: number) {
	const day = object(value);
	const date = dateMs(day.date);
	if (date < start || date > end) return fail("Connecteam returned a date outside the requested payroll period.");
	return {
		date: String(day.date), total_hours: hours(day.dailyTotalHours), work_hours: hours(day.dailyTotalWorkHours),
		paid_break_hours: hours(day.dailyTotalPaidBreakHours), unpaid_break_hours: hours(day.dailyTotalUnpaidBreakHours),
		approved: flag(day.isApproved), submitted: flag(day.isSubmitted), locked: flag(day.isLocked),
		pay_items: array(day.payItems, 100).map(value => { const item = object(value); const rule = object(item.payRule); return {
			hours: hours(item.hours), rule_id: label(rule.id), rule_code: label(rule.code), rule_type: label(rule.type), rule_name: label(rule.name),
		}; }),
		records: array(day.records, 100).map(value => { const record = object(value); return {
			activity_id: label(record.timeActivityId), ...timing(record),
		}; }),
	};
}
const sumRounded = (values: number[]) => Math.round(values.reduce((sum, value) => sum + value, 0) * 1_000_000) / 1_000_000;

export async function readConnecteamPayroll(input: ConnecteamPayrollInput, env: ConnecteamPayrollEnv, fetcher: Fetcher = (url, init) => fetch(url, init)) {
	if (!input || !["status", "period"].includes(input.action) || Object.keys(input).some(key => !["action", "start_date", "end_date"].includes(key))) return fail("Unsupported Connecteam payroll operation.");
	let start = 0;
	let end = 0;
	if (input.action === "status") {
		if (input.start_date !== undefined || input.end_date !== undefined) return fail("Status does not accept dates.");
	} else {
		start = dateMs(input.start_date);
		end = dateMs(input.end_date);
		if (end < start || (end - start) / dayMs + 1 > 45) return fail("Choose an inclusive period of 1–45 days.");
	}
	const key = env.CONNECTEAM_PAYROLL_API_KEY?.trim();
	const clock = env.CONNECTEAM_PAYROLL_CLOCK_ID?.trim();
	const configured = Boolean(key && clock && /^[1-9]\d{0,14}$/.test(clock));
	if (!configured) {
		if (input.action === "status") return { configured: false, connected: false, read_only: true, pending_shift_requests_verified: false };
		return fail("Connecteam payroll is not configured. Set the API key secret and expected clock ID in the Worker.");
	}
	const verifiedClock = Number(clock);
	if (!Number.isSafeInteger(verifiedClock)) return fail("Invalid configured Connecteam clock ID.");
	const clocks = array((await get(fetcher, key!, "/time-clock/v1/time-clocks")).data.timeClocks, 1000).map(object);
	const matching = clocks.filter(item => item.id === verifiedClock && item.isArchived === false);
	if (matching.length !== 1) return fail("Expected active Connecteam payroll clock was not uniquely returned. No employee data read.");
	const identity = { clock_id: verifiedClock, clock_name: label(matching[0].name) };
	if (input.action === "status") return { configured: true, connected: true, read_only: true, ...identity, pending_shift_requests_verified: false };
	const query = { startDate: input.start_date!, endDate: input.end_date! };
	const path = `/time-clock/v1/time-clocks/${verifiedClock}`;
	const [roster, sheets, activities] = await Promise.all([
		getRoster(fetcher, key!), get(fetcher, key!, `${path}/timesheet`, query), get(fetcher, key!, `${path}/time-activities`, query),
	]);
	if (sheets.data.startDate !== input.start_date || sheets.data.endDate !== input.end_date) return fail("Connecteam returned a different timesheet period.");
	const sheetUsers = groupByUser(array(sheets.data.users, 1000));
	const activityUsers = groupByUser(array(activities.data.timeActivitiesByUsers, 1000));
	const ids = [...new Set([...sheetUsers.keys(), ...activityUsers.keys()])].sort((a, b) => a - b);
	const users = ids.map(userId => {
		const sheet = sheetUsers.get(userId);
		const activitiesForUser = activityUsers.get(userId);
		const dailyRecords = sheet ? array(sheet.dailyRecords, 45).map(value => daily(value, start, end)) : [];
		if (new Set(dailyRecords.map(day => day.date)).size !== dailyRecords.length) return fail("Duplicate daily records; cannot reconcile safely.");
		const shifts = activitiesForUser ? array(activitiesForUser.shifts).map(activity) : [];
		const breaks = activitiesForUser ? array(activitiesForUser.manualBreaks).map(activity) : [];
		const timeOffs = activitiesForUser ? array(activitiesForUser.timeOffs).map(timeOff) : [];
		const warnings: string[] = [];
		if (!roster.has(userId)) warnings.push("USER_NOT_IN_ROSTER");
		if (!sheet && shifts.length) warnings.push("SHIFTS_WITHOUT_TIMESHEET");
		if (sheet && !activitiesForUser) warnings.push("TIMESHEET_WITHOUT_ACTIVITY_RECORD");
		if (shifts.some(s => !s.start || !s.end || s.end.timestamp <= s.start.timestamp)) warnings.push("OPEN_OR_INVALID_SHIFT");
		if (shifts.some(s => s.auto_clock_out === true)) warnings.push("AUTO_CLOCK_OUT");
		if (shifts.some(s => s.start && s.end && s.end.timestamp - s.start.timestamp > 16 * 3600)) warnings.push("SHIFT_OVER_16_HOURS_REVIEW");
		if (dailyRecords.some(d => d.approved !== true)) warnings.push("DAYS_NOT_CONFIRMED_APPROVED");
		if (dailyRecords.some(d => d.records.some(r => !r.start || !r.end))) warnings.push("TIMESHEET_RECORD_MISSING_PUNCH");
		if (timeOffs.length) warnings.push("VERIFY_TIME_OFF_CLASSIFICATION_WITH_MYOB");
		return { ...userIdentity(userId, roster), time_activity_user_returned: Boolean(activitiesForUser), timesheet_user_returned: Boolean(sheet),
			work_hours_decimal: sumRounded(dailyRecords.map(d => d.work_hours)), total_hours_decimal: sumRounded(dailyRecords.map(d => d.total_hours)),
			warnings, daily_records: dailyRecords, shifts, manual_breaks: breaks, time_offs: timeOffs };
	});
	const result = {
		configured: true, connected: true, read_only: true, ...identity, period: query, pending_shift_requests_verified: false,
		roster_count: roster.size, timesheet_user_count: sheetUsers.size, activity_user_count: activityUsers.size,
		work_hours_decimal_sum: sumRounded(users.map(user => user.work_hours_decimal)),
		timesheet_record_count: users.reduce((sum, user) => sum + user.daily_records.reduce((count, day) => count + day.records.length, 0), 0),
		users_not_returned_by_clock: [...roster.keys()].filter(id => !ids.includes(id)).map(id => userIdentity(id, roster)),
		users,
		limitations: ["Pending shift edit requests and approvals are not verified by this reader; check separately before payroll.",
			"Daily and pay-rule hours are Connecteam decimals and can round; use exact timestamps and applicable break/pay rules for reconciliation. MYOB remains authoritative for pay rates and amounts.",
			"No time entries can mean no work or missing data; do not infer leave or zero pay. Verify eligibility, holidays, time-off classifications and roster mapping."]
	};
	if (JSON.stringify(result).length > resultLimit) return fail("Payroll response too large; shorten period and reconcile all date slices.");
	return result;
}
