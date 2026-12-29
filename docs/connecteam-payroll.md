# Connecteam payroll reader

The owner-authenticated MCP exposes `read_connecteam_payroll` with two read-only operations:

- `{"action":"status"}` verifies the configured active clock without retrieving employee data.
- `{"action":"period","start_date":"YYYY-MM-DD","end_date":"YYYY-MM-DD"}` retrieves an inclusive 1–45 day range, roster identities, daily/pay-rule hours, original timestamps, shifts, manual breaks, time off and warnings. No external caller can select the host, clock, upstream path, HTTP method or credential.

## Configuration and rollout

1. Review and deploy the source change through the existing GitHub/Cloudflare process. The proposed source audit ceiling is 105 (previously 104) and the authenticated inventory test expects 111 unique tools (previously 110). No existing tools are removed or renamed.
2. In the existing production Cloudflare Worker, set a dedicated encrypted secret named `CONNECTEAM_PAYROLL_API_KEY` and a Worker variable `CONNECTEAM_PAYROLL_CLOCK_ID` containing the verified active API clock identifier. Obtain the key from the business owner's Connecteam Integration Center. Never place it in GitHub, chat, command arguments, test fixtures, or logs. API/UI clock identifiers may differ; confirm with the supported time-clocks endpoint. Do not configure a caller-selected clock.
3. Invoke status through the installed owner-authenticated MCP connector without a browser. Require `configured:true` and `connected:true`.
4. Read the last completed pay period with the period operation. Compare the roster, daily totals, exact timestamps and activity records against the existing Connecteam screen and MYOB wage records. Connecteam sums decimal days with possible rounding; do not treat the sum as an exact net duration or calculate MYOB wages from it. Reconcile before accepting the integration.
5. Use this reader in the scheduled payroll skill only after successful independent connection and historical verification. Retain existing approval and payment gates.

## Guardrails

- Only documented GET endpoints at api.connecteam.com, with redirects rejected, bounded responses, capped paging, a fixed active clock identity and sanitized failures. No automatic write or payment routes.
- Roster contacts, custom fields, clock locations, notes, attachments and monetary pay rates are excluded. Keep returned employee names, ids and shift information in the owner's private payroll context, not shared project comments.
- Pending shift-edit requests and approval workflows are **not** verified by this reader. Check them independently. Do not interpret missing records as zero entitlement or assume time off classification. MYOB remains authoritative for pay rates, public holidays, leave treatment and amounts.
- An unset key or clock fails closed; status reports unconfigured. Disable or rotate the dedicated Connecteam key immediately if access is no longer required.

Unit test: `node --experimental-strip-types --test scripts/test-connecteam-payroll.mjs`. Both PR validation and production deployment run it. Authentication catalog verification is part of `npm run test:mcp-auth`.

Official references: [Timesheet totals](https://developer.connecteam.com/docs/time-clock-timesheet), [Time activities](https://developer.connecteam.com/docs/time-clock-time-activities), [Users](https://developer.connecteam.com/docs/read-users-data).
