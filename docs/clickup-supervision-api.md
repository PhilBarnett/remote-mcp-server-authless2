# Coordinator ClickUp API access

Phil authorised this integration on 5 December 2026 to reduce repeated official
ClickUp MCP calls. It does not authorise another business project or business
write. The existing supervisor and independent outage watch keep their schedules.

## Deployment order

1. Deploy the private `CoordinatorClickUpAccess` entrypoint and its tests to the
   existing staging coordinator. Its existing public HTTP handler remains404.
   Existing credentials, Cron, assignment registrations and workflows are retained.
2. After that deployment succeeds, connect one authenticated Business MCP tool
   through a named Cloudflare service binding. This ordering avoids binding the
   production MCP to an entrypoint that does not yet exist.
3. Independently read a live portfolio and heartbeat snapshot. Exercise a bounded
   reporting patch with independent readback before claiming full commissioning.

## Scope and safeguards

The private service holds the existing ClickUp read/projection credentials. They
never appear in responses, logs or the MCP Worker. Every upstream destination is
fixed to `https://api.clickup.com`; redirects and arbitrary URLs are refused.
Reads cover eight explicitly admitted originals, their two Premium workstreams, the
linked-width regression, the completed panel build, the portfolio, the fixed
control page and Stage5 heartbeat. A portfolio snapshot reads current full
paginated comments/replies, checks authority-comment presence, original homes and
registry membership with `include_timl=true`. Free-text revocations still require
the supervising agent's review; structural admission is not business permission.

`snapshot` with scope `heartbeat` reads only Stage5 task/comments. Scope `portfolio`
also reads all eight originals, the panel and registry. `include_related=true`
adds baseline build/workstream records; ordinary cycles need not repeat it.
`task` retrieves one allowlisted task with its full comment history.
The five added originals are read-only via this adapter: its existing three-task
report/evidence write allowlist is unchanged. Return only the specific Working
Chat custom field; an absent value or description truncation marker is not a
verified field/header. Unknown active registry entries stay unfetched and mark
coverage incomplete. Exact pinned authority markers may follow a plain-English
header; inspect all actual comments/replies for owner authority or revocation.

`read_report` retrieves only the selected allowlisted panel, portfolio text or
original description in one GET. It explicitly does not verify authority or
comment history. Use it for a changed-page concurrency check or a necessary
external readback, never as a substitute for the initial complete portfolio
snapshot and current authority review. A successful mutation already includes
an independent upstream GET readback: do not repeat a full portfolio snapshot
merely to verify it again. Evidence posting reuses its fresh authority history
for marker checks, then independently reads the history back after POST.

The former three-project routine cost 15 snapshot requests plus four reporting
requests. Current-sized eight-project history mock needs 55 GETs before reporting;
actual pagination, replies and heartbeat can vary. Never exceed the existing 60/min
cap; a budget failure must be reported incomplete, with current targeted fallback. Additional business work, changed-authority checks,
pagination growth and unresolved writes can legitimately add requests. Counts
are not quotas that justify skipping evidence. No cadence change is required.

Reporting supports exact-fragment `preview_report` and confirmed `apply_report`
for the fixed panel, portfolio description or three original task summaries.
Original authority/audit tails cannot be edited. A fresh source hash must match;
user edits cause refusal rather than overwrite. Read-before-write is optimistic:
ClickUp provides no atomic compare-and-swap guarantee for this content API.
The service independently reads each actual write back. Plan lifetime is one hour.
`evidence` posts only to an original task, using an exact request-ID marker and
durable reservation. It cannot post worker receipts/heartbeats or staff/customer
messages. Unknown acknowledgements reconcile by reads; no automatic write replay.

Mutation success bodies are acknowledgements only: empty or non-JSON 2xx bodies
are accepted only as a signal to perform the mandatory independent GET. They
never establish a verified report or comment. Reads still require valid JSON.
Reports retain the raw pre-write hash lock and return actual/expected hashes.
Post-write comparison additionally permits a single backslash before an
intraword underscore in plain prose; code, links, URLs, HTML, other Markdown,
whitespace and the entire historical/audit tail remain exact. The earlier panel
snapshot is protected in full. Unexpected differences block verification.

A reserved write can be reconciled by GET after its one-hour plan expiry, without
another PUT. Expiry still blocks every unreserved mutation. Legacy plans without
the new readback fingerprint require exact equality; the first live failed
request `supervisor_panel_20261206T165243Z_api_v1` remains reserved for manual
audit reconciliation, never a new-ID replay. These response-shape tests are
simulated regressions, not evidence of the original live acknowledgement's
unexposed HTTP status/body or acceptance of this unreleased repair.

A dedicated Durable Object serialises access, persists reservations and limits
this service to60 upstream API calls per minute, leaving headroom under ClickUp's
100/minute Business token allowance. Upstream429 responses persist a cooldown.
This service uses ClickUp's standard API, not its daily official-MCP allowance.
Incomplete pagination, source/identity failures or budget exhaustion are blocked,
not presented as empty history, healthy heartbeat or project progress.

Tests use the actual module with SQLite plus native workerd RPC/DO transport and
simulated ClickUp responses. They are not live ClickUp acceptance.

The authenticated `manage_clickup_coordinator` tool uses the existing
`business:manage` OAuth gate. Its `CLICKUP_COORDINATOR` named service binding
targets the already-deployed private entrypoint. No public ClickUp proxy or new
credential is introduced. The tool validates action-specific fields before RPC;
the private service independently validates scope and reporting guards.
