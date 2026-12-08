"""Inspect the fixed staging coordinator using GitHub's existing secret."""
import datetime
import json
import os
from pathlib import Path
import time
import urllib.error
import urllib.request

ACCOUNT = "cd45146ac484e04b2dbe657e83fdf810"
WORKER = "blindmotion-coordinator-staging"
WORKFLOW = "blindmotion-pr-inspection-staging"
INSTANCE = "bm-stage5-business-products-01"
VISIBLE_VARS = {
    "ALLOWED_CLICKUP_TASK_IDS", "CLICKUP_PROJECTION_TASK_ID",
    "ALERT_CLICKUP_TASK_ID", "RECEIPT_RECOVERY_POLICY", "HEARTBEAT_ENABLED",
    "ALLOWED_GITHUB_REPOSITORIES", "CF_AI_REGISTERED_PR_ASSIGNMENTS",
    "SCHEDULED_PR_ASSIGNMENTS", "SCHEDULED_BUSINESS_ASSIGNMENTS",
    "ALLOWED_BUSINESS_TASK_IDS",
}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request_api(path, token, opener, settings=None, query=None, status_update=None):
    headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}
    data = None
    if settings is not None:
        boundary = "blindmotion-staging-settings"
        data = ("--" + boundary + '\r\nContent-Disposition: form-data; name="settings"\r\n'
                'Content-Type: application/json\r\n\r\n' + json.dumps(settings) +
                "\r\n--" + boundary + "--\r\n").encode()
        headers["Content-Type"] = "multipart/form-data; boundary=" + boundary
    if query is not None:
        data = json.dumps(query).encode()
        headers["Content-Type"] = "application/json"
    if status_update is not None:
        data = json.dumps(status_update).encode()
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(
        "https://api.cloudflare.com/client/v4/accounts/" + ACCOUNT + path,
        headers=headers, data=data, method="PATCH" if status_update is not None else "POST" if query is not None else "PATCH" if settings is not None else "GET",
    )
    try:
        response = opener.open(request, timeout=30)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        payload = json.loads(response.read(2_000_001))
        evidence = {
            "http_status": response.status,
            "success": payload.get("success") is True,
            "ray": response.headers.get("cf-ray"),
            "error_codes": [item.get("code") for item in payload.get("errors", [])],
        }
        return evidence, payload.get("result")


def read(path, token, opener):
    return request_api(path, token, opener)


def inspect_reconciliation(token, opener, job_id=INSTANCE, timeframe=None):
    timeframe = timeframe or {"from": 1796124000000, "to": 1796127600000}
    evidence, keys = request_api(
        "/workers/observability/telemetry/keys", token, opener, query={"timeframe": timeframe},
    )
    result = {"keys_access": evidence, "timeframe": timeframe}
    if not evidence["success"]:
        return result
    key_names = set()
    def discover(value):
        if isinstance(value, list):
            for item in value:
                discover(item)
        elif isinstance(value, dict):
            for field in ("key", "name"):
                if isinstance(value.get(field), str):
                    key_names.add(value[field])
            for item in value.values():
                if isinstance(item, (list, dict)):
                    discover(item)
    discover(keys)
    service_key = next((k for k in ["$workers.scriptName", "$metadata.service"] if k in key_names), None)
    if service_key is None:
        result["state"] = "service_filter_unavailable"
        result["available_key_names"] = sorted(key_names)
        return result
    evidence, query = request_api(
        "/workers/observability/telemetry/query", token, opener, query={
            "queryId": "bm-stage5-business-reconciliation", "timeframe": timeframe,
            "view": "events", "limit": 200, "dry": True,
            "parameters": {"filters": [{"key": service_key, "operation": "eq",
                                        "type": "string", "value": WORKER}]},
        },
    )
    result["query_access"] = evidence
    if not evidence["success"]:
        return result
    observations = []
    def collect(value):
        if isinstance(value, str) and value.startswith(("{", "[")):
            try:
                collect(json.loads(value))
            except json.JSONDecodeError:
                pass
        elif isinstance(value, list):
            for item in value:
                collect(item)
        elif isinstance(value, dict):
            if value.get("jobId") == job_id and isinstance(value.get("state"), str) and "dispatchReserved" in value:
                observations.append({key: value.get(key) for key in [
                    "jobId", "digest", "state", "dispatchReserved", "dispatchReservedAt",
                    "checkedAt", "workflowStatus", "workerRuntime", "automaticRedispatch",
                ]})
            for item in value.values():
                collect(item)
    collect(query)
    result["observations"] = list({json.dumps(item, sort_keys=True): item for item in observations}.values())
    result["response_fields"] = sorted(query) if isinstance(query, dict) else []
    result["state"] = "verified" if any(o.get("state") == "verified" for o in observations) else "unconfirmed"
    return result


def clean_completed_registration(settings, instance, token, opener):
    if not isinstance(instance, dict) or instance.get("status") != "complete":
        raise RuntimeError("Commissioning Workflow completion is unverified")
    output = instance.get("output", {})
    if output.get("jobId") != INSTANCE or output.get("state") != "verified":
        raise RuntimeError("Commissioning Workflow result does not match verified job")
    bindings = settings["bindings"]
    by_name = {b["name"]: b for b in bindings}
    if len(by_name) != len(bindings):
        raise RuntimeError("Duplicate binding names prevent settings cleanup")
    registry = by_name["SCHEDULED_BUSINESS_ASSIGNMENTS"]
    allowlist = by_name["ALLOWED_BUSINESS_TASK_IDS"]
    if registry["type"] != "plain_text" or allowlist["type"] != "plain_text":
        raise RuntimeError("Commissioning variable types changed")
    assignments = json.loads(registry["text"])
    expected = [{
        "job": {"jobId": INSTANCE, "kind": "business-source", "taskId": "14ym01uz1g4",
                "method": "products", "query": {"site": "blindmotion", "status": "publish",
                "search": "Fabric Sample", "limit": 1}, "maxPages": 5},
        "opensAt": "2026-12-01T11:10:00.000Z", "closesAt": "2026-12-01T11:45:00.000Z",
    }]
    if assignments == [] and allowlist["text"] == "":
        return {"state": "already_clean", "write_performed": False}
    if assignments != expected or allowlist["text"] != "14ym01uz1g4":
        raise RuntimeError("Current registration differs from completed commissioning job")
    replacements = {"SCHEDULED_BUSINESS_ASSIGNMENTS": "[]", "ALLOWED_BUSINESS_TASK_IDS": ""}
    return update_variables(bindings, replacements, token, opener)


def settings_receipt(stage, evidence, **details):
    # Persist only provider receipt fields and comparison metadata, never values.
    receipt = {key: evidence.get(key) for key in
               ("http_status", "success", "ray", "error_codes")}
    print(json.dumps({"event": "coordinator_settings_" + stage,
                      "checked_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                      "receipt": receipt, **details}, sort_keys=True), flush=True)


def binding_differences(before, after, replacements):
    if not isinstance(after, dict) or not isinstance(after.get("bindings"), list):
        return [{"name": "<inventory>", "fields": ["bindings"]}]
    stored = after["bindings"]
    if any(not isinstance(b, dict) or not isinstance(b.get("name"), str) for b in stored):
        return [{"name": "<inventory>", "fields": ["invalid_binding"]}]
    by_name = {b["name"]: b for b in stored}
    if len(by_name) != len(stored):
        return [{"name": "<inventory>", "fields": ["duplicate_names"]}]
    differences = []
    for name in sorted(set(before) | set(by_name)):
        if name not in before or name not in by_name:
            differences.append({"name": name, "fields": ["presence"]})
            continue
        expected = dict(before[name])
        if name in replacements:
            expected["text"] = replacements[name]
        fields = sorted(key for key in set(expected) | set(by_name[name])
                        if key not in expected or key not in by_name[name]
                        or expected[key] != by_name[name][key])
        if fields:
            differences.append({"name": name, "fields": fields})
    return differences


def update_variables(bindings, replacements, token, opener):
    by_name = {b["name"]: b for b in bindings}
    if len(by_name) != len(bindings) or not set(replacements) <= set(by_name):
        raise RuntimeError("Invalid settings binding inventory; no write performed")
    next_bindings = [
        {"name": b["name"], "type": "plain_text", "text": replacements[b["name"]]}
        if b["name"] in replacements else {"name": b["name"], "type": "inherit"}
        for b in bindings
    ]
    path = "/workers/scripts/" + WORKER + "/settings"
    try:
        evidence, _ = request_api(path, token, opener, {"bindings": next_bindings})
    except Exception as error:
        # The provider may have applied an unacknowledged write. Never retry it.
        evidence = {"success": False}
        settings_receipt("write", evidence, error_type=type(error).__name__)
    else:
        settings_receipt("write", evidence)
    write_confirmed = (evidence.get("success") is True
                       and isinstance(evidence.get("http_status"), int)
                       and 200 <= evidence["http_status"] < 300)
    readbacks = []
    # A confirmed write gets at most three GETs (1s + 2s backoff). A refused or
    # uncertain write gets one diagnostic GET, and can never become verified.
    for attempt in range(1, 4 if write_confirmed else 2):
        if attempt > 1:
            time.sleep(attempt - 1)
        try:
            read_evidence, after = read(path, token, opener)
        except Exception as error:
            read_evidence = {"success": False}
            differences = [{"name": "<readback>", "fields": ["unavailable"]}]
            settings_receipt("readback", read_evidence, attempt=attempt,
                             differences=differences, error_type=type(error).__name__)
        else:
            differences = binding_differences(by_name, after, replacements)
            if (read_evidence.get("success") is not True
                    or not isinstance(read_evidence.get("http_status"), int)
                    or not 200 <= read_evidence["http_status"] < 300):
                differences = [{"name": "<readback>", "fields": ["unconfirmed"]}]
            settings_receipt("readback", read_evidence, attempt=attempt,
                             differences=differences)
        readbacks.append(read_evidence)
        if write_confirmed and not differences:
            return {"state": "verified_clean", "write_performed": True,
                    "write": evidence, "readback": read_evidence,
                    "readback_attempts": attempt, "readbacks": readbacks}
    if not write_confirmed:
        raise RuntimeError("Settings write unconfirmed; receipts retained; inspect before retry")
    raise RuntimeError("Settings readback unverified after 3 GETs; receipts retained; no repeated write")


STAGING_TEXT_JOB = {"jobId": "bm-stage6-staging-text-01", "kind": "staging-text", "taskId": "14ym01uvyd5"}
STAGING_TEXT_FRESH_JOB = {**STAGING_TEXT_JOB, "jobId": "bm-stage6-staging-text-02"}
CURTAIN_READINESS_JOB = {
    "jobId": "bm-stage6-curtain-readiness-01",
    "kind": "curtain-readiness",
    "taskId": "14ym01uvycn",
}


CURTAIN_READINESS_TRIAL_JOB = {**CURTAIN_READINESS_JOB, "jobId": "bm-stage6-curtain-readiness-02"}
CURTAIN_READINESS_FRESH_JOB = {**CURTAIN_READINESS_JOB, "jobId": "bm-stage6-curtain-readiness-03"}


def activate_business_assignment(settings, registration, expected_job, token, opener):
    if set(registration) != {"job", "opensAt", "closesAt"} or registration["job"] != expected_job:
        raise RuntimeError("Staging text registration differs from accepted business assignment")
    opens = datetime.datetime.fromisoformat(registration["opensAt"].replace("Z", "+00:00"))
    closes = datetime.datetime.fromisoformat(registration["closesAt"].replace("Z", "+00:00"))
    if opens.tzinfo != datetime.timezone.utc or closes.tzinfo != datetime.timezone.utc or closes <= opens:
        raise RuntimeError("Invalid staging text start window")
    bindings = settings["bindings"]
    by_name = {b["name"]: b for b in bindings}
    service = by_name.get("BLINDMOTION_STAGING_TEXT", {})
    if len(by_name) != len(bindings) or any(by_name.get(name, {}).get("type") != "plain_text"
            for name in ("SCHEDULED_BUSINESS_ASSIGNMENTS", "ALLOWED_BUSINESS_TASK_IDS")):
        raise RuntimeError("Staging registration binding inventory changed")
    if expected_job.get("kind") == "staging-text" and (
            service.get("type") != "service" or service.get("entrypoint") != "CoordinatorStagingText"):
        raise RuntimeError("Reviewed staging text service binding is unavailable")
    if expected_job.get("kind") == "curtain-readiness" and any(
            by_name.get(name, {}).get("type") != "secret_text"
            for name in ("CLICKUP_READ_TOKEN", "CLICKUP_PROJECTION_TOKEN")):
        raise RuntimeError("Readiness source or projection secret binding is unavailable")
    current = json.loads(by_name["SCHEDULED_BUSINESS_ASSIGNMENTS"]["text"])
    allowed = by_name["ALLOWED_BUSINESS_TASK_IDS"]["text"]
    if current == [registration] and allowed == expected_job["taskId"]:
        return {"state": "already_registered", "write_performed": False, "registration": registration}
    if current != [] or allowed != "":
        previous_job = current[0].get("job") if isinstance(current, list) and len(current) == 1 else None
        if expected_job != CURTAIN_READINESS_TRIAL_JOB or previous_job != CURTAIN_READINESS_JOB or allowed != expected_job["taskId"]:
            raise RuntimeError("Another business registration is active")
        prior_access, prior = read("/workflows/" + WORKFLOW + "/instances/" + CURTAIN_READINESS_JOB["jobId"], token, opener)
        output = prior.get("output", {}) if isinstance(prior, dict) else {}
        if not prior_access["success"] or not isinstance(prior, dict) or prior.get("status") != "complete" or output.get("jobId") != CURTAIN_READINESS_JOB["jobId"] or \
                output.get("state") != "verified" or output.get("projection", {}).get("taskId") != expected_job["taskId"]:
            raise RuntimeError("Original readiness trial must have a verified completion before the fresh trial")

    if expected_job == CURTAIN_READINESS_FRESH_JOB:
        prior_access, prior = read("/workflows/" + WORKFLOW + "/instances/" + CURTAIN_READINESS_TRIAL_JOB["jobId"], token, opener)
        output = prior.get("output", {}) if isinstance(prior, dict) else {}
        if not prior_access["success"] or not isinstance(prior, dict) or prior.get("status") != "complete" or \
                output.get("jobId") != CURTAIN_READINESS_TRIAL_JOB["jobId"] or output.get("state") != "verified" or \
                output.get("projection", {}).get("taskId") != expected_job["taskId"] or not output.get("projection", {}).get("commentId"):
            raise RuntimeError("Recovered original job must be verified before the fresh unattended trial")

    if expected_job == STAGING_TEXT_FRESH_JOB:
        prior_access, prior = read("/workflows/" + WORKFLOW + "/instances/" + STAGING_TEXT_JOB["jobId"], token, opener)
        output = prior.get("output", {}) if isinstance(prior, dict) else {}
        evidence = output.get("evidence", {})
        if not prior_access["success"] or not isinstance(prior, dict) or prior.get("status") != "complete" or \
                output.get("jobId") != STAGING_TEXT_JOB["jobId"] or output.get("state") != "verified" or \
                evidence.get("restored") is not True or not evidence.get("originalSha256") or \
                evidence.get("originalSha256") != evidence.get("restoredSha256") or \
                output.get("projection", {}).get("taskId") != expected_job["taskId"] or not output.get("projection", {}).get("commentId"):
            raise RuntimeError("Original staging assignment must be restored and verified before the fresh trial")
        if by_name.get("CLICKUP_PROJECTION_TOKEN", {}).get("type") != "secret_text":
            raise RuntimeError("Staging projection secret binding is unavailable")

    if datetime.datetime.now(datetime.timezone.utc) >= closes:
        raise RuntimeError("Registered start window has expired")
    result = update_variables(bindings, {
        "SCHEDULED_BUSINESS_ASSIGNMENTS": json.dumps([registration], separators=(",", ":")),
        "ALLOWED_BUSINESS_TASK_IDS": expected_job["taskId"],
    }, token, opener)
    return {**result, "state": "verified_registered", "registration": registration}


def activate_staging_text(settings, registration, token, opener):
    return activate_business_assignment(settings, registration, STAGING_TEXT_JOB, token, opener)


def cleanup_staging_text(settings, instance, registration, token, opener):
    job = registration["job"]
    if job not in [STAGING_TEXT_JOB, STAGING_TEXT_FRESH_JOB]:
        raise RuntimeError("Unexpected staging cleanup assignment")
    output = instance.get("output", {}) if isinstance(instance, dict) else {}
    evidence = output.get("evidence", {})
    if not isinstance(instance, dict) or instance.get("status") != "complete" or output.get("jobId") != job["jobId"] or \
            output.get("state") != "verified" or output.get("taskId") != "14ym01uvyd5" or \
            evidence.get("restored") is not True or not evidence.get("originalSha256") or \
            evidence.get("originalSha256") != evidence.get("restoredSha256"):
        raise RuntimeError("Verified original-content restoration is required before cleanup")
    if output.get("projection", {}).get("taskId") != job["taskId"] or not output.get("projection", {}).get("commentId"):
        raise RuntimeError("Verified staging projection is required before cleanup")
    bindings = settings["bindings"]
    by_name = {b["name"]: b for b in bindings}
    current = json.loads(by_name["SCHEDULED_BUSINESS_ASSIGNMENTS"]["text"])
    allowed = by_name["ALLOWED_BUSINESS_TASK_IDS"]["text"]
    if current == [] and allowed == "":
        return {"state": "already_clean", "write_performed": False}
    if current != [registration] or allowed != "14ym01uvyd5":
        raise RuntimeError("Current business registration differs from the completed job")
    return update_variables(bindings, {"SCHEDULED_BUSINESS_ASSIGNMENTS": "[]",
                                     "ALLOWED_BUSINESS_TASK_IDS": ""}, token, opener)



def recover_curtain_readiness(instance, token, opener, job):
    if not isinstance(instance, dict):
        raise RuntimeError("Original readiness instance is unavailable")
    if instance.get("status") in {"complete", "queued", "running", "waiting"}:
        return {"state": "already_active_or_complete", "restart_performed": False}
    if job == CURTAIN_READINESS_FRESH_JOB:
        raise RuntimeError("Fresh unattended trial cannot be manually recovered")
    errors = {
        CURTAIN_READINESS_JOB["jobId"]: ("Missing verified ledger entry", "read-curtain-qa-evidence"),
        CURTAIN_READINESS_TRIAL_JOB["jobId"]: ({"GitHub readiness read failed (403)", "GitHub rate limit persisted after bounded reset wait"}, "read-curtain-pull-request"),
    }
    expected_error, checkpoint = errors[job["jobId"]]
    accepted_errors = expected_error if isinstance(expected_error, set) else {expected_error}
    if instance.get("status") != "errored" or instance.get("error", {}).get("message") not in accepted_errors:
        raise RuntimeError("Readiness failure differs from the diagnosed condition")
    path = "/workflows/" + WORKFLOW + "/instances/" + job["jobId"]
    # Recover only the exact diagnosed original instance at its failed source.
    # Retain its job ID, intake reservation and duplicate-projection guard.
    evidence, _ = request_api(path + "/status", token, opener,
                             status_update={"status": "restart", "from": {"name": checkpoint}})
    readback, after = read(path, token, opener)
    if not evidence["success"] or not readback["success"]:
        raise RuntimeError("Original instance recovery is unconfirmed; inspect before retry")
    return {"state": "restart_requested", "restart_performed": True,
            "write": evidence, "readback": readback, "observed_status": after.get("status")}



def cleanup_curtain_readiness(settings, instance, registration, token, opener):
    job = registration["job"]
    output = instance.get("output", {}) if isinstance(instance, dict) else {}
    if job not in [CURTAIN_READINESS_JOB, CURTAIN_READINESS_TRIAL_JOB, CURTAIN_READINESS_FRESH_JOB] or not isinstance(instance, dict) or \
            instance.get("status") != "complete" or output.get("jobId") != job["jobId"] or \
            output.get("state") != "verified" or output.get("projection", {}).get("taskId") != job["taskId"] or \
            not output.get("projection", {}).get("commentId"):
        raise RuntimeError("Readiness cleanup requires the exact completed job and verified projection")
    bindings = settings["bindings"]
    by_name = {b["name"]: b for b in bindings}
    current = json.loads(by_name["SCHEDULED_BUSINESS_ASSIGNMENTS"]["text"])
    allowed = by_name["ALLOWED_BUSINESS_TASK_IDS"]["text"]
    if current == [] and allowed == "":
        return {"state": "already_clean", "write_performed": False}
    if current != [registration] or allowed != job["taskId"]:
        raise RuntimeError("Current business registration differs from the completed readiness job")
    return update_variables(bindings, {"SCHEDULED_BUSINESS_ASSIGNMENTS": "[]",
                                      "ALLOWED_BUSINESS_TASK_IDS": ""}, token, opener)


def main():
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "")
    if not token:
        raise RuntimeError("Existing CLOUDFLARE_API_TOKEN secret is unavailable")
    if os.environ.get("CLOUDFLARE_ACCOUNT_ID") != ACCOUNT:
        raise RuntimeError("Existing Cloudflare account does not match staging account")
    opener = urllib.request.build_opener(NoRedirect)
    request_path = Path("operations/coordinator-staging.json")
    operation = json.loads(request_path.read_text()) if request_path.exists() else {"action": "inspect"}
    readiness_actions = {"register_curtain_readiness", "inspect_curtain_readiness", "recover_curtain_readiness", "cleanup_curtain_readiness"}
    staging_actions = {"register_staging_text", "inspect_staging_text", "cleanup_staging_text"} | readiness_actions
    if operation.get("action") in staging_actions:
        if set(operation) != {"action", "registration"}:
            raise RuntimeError("Invalid staging text activation request")
        expected_job = STAGING_TEXT_JOB
        if operation["action"] in {"register_staging_text", "inspect_staging_text", "cleanup_staging_text"} and operation["registration"].get("job") == STAGING_TEXT_FRESH_JOB:
            expected_job = STAGING_TEXT_FRESH_JOB
        if operation["action"] in readiness_actions:
            expected_job = CURTAIN_READINESS_JOB
            if operation["registration"].get("job") == CURTAIN_READINESS_TRIAL_JOB:
                expected_job = CURTAIN_READINESS_TRIAL_JOB
            if operation["registration"].get("job") == CURTAIN_READINESS_FRESH_JOB:
                expected_job = CURTAIN_READINESS_FRESH_JOB
        if operation["registration"].get("job") != expected_job:
            raise RuntimeError("Unexpected registered staging text assignment")
    elif set(operation) != {"action"} or operation["action"] not in {"inspect", "cleanup_completed_commissioning", "inspect_reconciliation"}:
        raise RuntimeError("Unsupported staging operation")
    report = {
        "checked_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "worker": WORKER,
        "runtime": "github_actions",
        "run_id": os.environ.get("GITHUB_RUN_ID"),
        "run_attempt": os.environ.get("GITHUB_RUN_ATTEMPT"),
        "commit": os.environ.get("GITHUB_SHA"),
        "owner": "ChatGPT Work",
    }
    settings_evidence, settings = read("/workers/scripts/" + WORKER + "/settings", token, opener)
    report["settings_access"] = settings_evidence
    if settings_evidence["success"] and isinstance(settings, dict):
        bindings = settings.get("bindings", [])
        report["bindings"] = [{"name": b.get("name"), "type": b.get("type")} for b in bindings]
        report["variables"] = {
            b["name"]: b.get("text") for b in bindings
            if b.get("type") == "plain_text" and b.get("name") in VISIBLE_VARS
        }
    observed_instance = operation["registration"]["job"]["jobId"] if operation["action"] in staging_actions else INSTANCE
    report["instance_id"] = observed_instance
    instance_evidence, instance = read(
        "/workflows/" + WORKFLOW + "/instances/" + observed_instance, token, opener,
    )
    report["workflow_access"] = instance_evidence
    if instance_evidence["success"] and isinstance(instance, dict):
        report["instance"] = {
            key: instance.get(key) for key in ["id", "status", "start", "end", "version_id", "error"]
        }
        output = instance.get("output")
        if isinstance(output, dict):
            report["instance"]["result"] = {
                key: output.get(key) for key in ["jobId", "state", "runtime", "modelCalls", "sourceDigest", "intakeDigest"]
            }
            if output.get("kind") in {"staging-text", "curtain-readiness"}:
                report["instance"]["result"]["evidence"] = output.get("evidence")
                report["instance"]["result"]["projection"] = output.get("projection")
    if operation["action"] == "cleanup_completed_commissioning":
        if not settings_evidence["success"] or not instance_evidence["success"]:
            raise RuntimeError("Staging access is unverified; cleanup cannot proceed")
        report["cleanup"] = clean_completed_registration(settings, instance, token, opener)
    if operation["action"] == "inspect_reconciliation":
        report["reconciliation"] = inspect_reconciliation(token, opener)
    if operation["action"] in {"register_staging_text", "register_curtain_readiness"}:
        if not settings_evidence["success"]:
            raise RuntimeError("Staging settings access is unverified")
        report["activation"] = activate_business_assignment(settings, operation["registration"], expected_job, token, opener)
    if operation["action"] in {"inspect_staging_text", "inspect_curtain_readiness"}:
        opens = datetime.datetime.fromisoformat(operation["registration"]["opensAt"].replace("Z", "+00:00"))
        report["reconciliation"] = inspect_reconciliation(token, opener, observed_instance, {
            "from": int(opens.timestamp() * 1000),
            "to": int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000),
        })
    if operation["action"] == "cleanup_staging_text":
        if not settings_evidence["success"] or not instance_evidence["success"]:
            raise RuntimeError("Staging job/settings access is unverified")
        report["cleanup"] = cleanup_staging_text(settings, instance, operation["registration"], token, opener)
    if operation["action"] == "recover_curtain_readiness":
        if not instance_evidence["success"]:
            raise RuntimeError("Original readiness instance access is unverified")
        report["recovery"] = recover_curtain_readiness(instance, token, opener, expected_job)
    if operation["action"] == "cleanup_curtain_readiness":
        if not settings_evidence["success"] or not instance_evidence["success"]:
            raise RuntimeError("Readiness cleanup source or settings access is unverified")
        report["cleanup"] = cleanup_curtain_readiness(settings, instance, operation["registration"], token, opener)
    print(json.dumps(report, indent=2, sort_keys=True))
    expected_pending = operation["action"] in {"register_staging_text", "register_curtain_readiness"} and instance_evidence["http_status"] == 404
    if not settings_evidence["success"] or (not instance_evidence["success"] and not expected_pending):
        raise SystemExit(1)


if __name__ == "__main__":
    main()

