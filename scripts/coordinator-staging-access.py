"""Inspect the fixed staging coordinator using GitHub's existing secret."""
import datetime
import json
import os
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


def read(path, token, opener):
    request = urllib.request.Request(
        "https://api.cloudflare.com/client/v4/accounts/" + ACCOUNT + path,
        headers={"Authorization": "Bearer " + token, "Accept": "application/json"},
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


def main():
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "")
    if not token:
        raise RuntimeError("Existing CLOUDFLARE_API_TOKEN secret is unavailable")
    if os.environ.get("CLOUDFLARE_ACCOUNT_ID") != ACCOUNT:
        raise RuntimeError("Existing Cloudflare account does not match staging account")
    opener = urllib.request.build_opener(NoRedirect)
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
    instance_evidence, instance = read(
        "/workflows/" + WORKFLOW + "/instances/" + INSTANCE, token, opener,
    )
    report["workflow_access"] = instance_evidence
    if instance_evidence["success"] and isinstance(instance, dict):
        report["instance"] = {
            key: instance.get(key) for key in ["id", "status", "start", "end", "version_id"]
        }
        output = instance.get("output")
        if isinstance(output, dict):
            report["instance"]["result"] = {
                key: output.get(key) for key in ["jobId", "state", "runtime", "modelCalls", "sourceDigest"]
            }
    print(json.dumps(report, indent=2, sort_keys=True))
    if not settings_evidence["success"] or not instance_evidence["success"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
