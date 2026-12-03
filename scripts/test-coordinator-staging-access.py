"""Offline regression checks for the actual encrypted staging operations script."""
import contextlib
import copy
import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "staging_access", Path(__file__).with_name("coordinator-staging-access.py"))
ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)

OK = {"http_status": 200, "success": True, "ray": "test-ray", "error_codes": []}
DENIED = {"http_status": 403, "success": False, "ray": "denied-ray", "error_codes": [10000]}


class SettingsReceipts(unittest.TestCase):
    def setUp(self):
        self.bindings = [
            {"name": "SCHEDULED_BUSINESS_ASSIGNMENTS", "type": "plain_text", "text": "[registered]"},
            {"name": "ALLOWED_BUSINESS_TASK_IDS", "type": "plain_text", "text": "task"},
            {"name": "HEARTBEAT_ENABLED", "type": "plain_text", "text": "true"},
            {"name": "SECRET", "type": "secret_text", "opaque": "never-log-this"},
            {"name": "SERVICE", "type": "service", "service": "fixed-service"},
        ]
        self.replacements = {"SCHEDULED_BUSINESS_ASSIGNMENTS": "[]", "ALLOWED_BUSINESS_TASK_IDS": ""}
        self.after = copy.deepcopy(self.bindings)
        for b in self.after:
            if b["name"] in self.replacements:
                b["text"] = self.replacements[b["name"]]
        self.output = io.StringIO()

    def run_update(self, reads, write=OK, error=None):
        def read_effect(*args):
            # The write receipt must already be durable before any GET.
            self.assertIn('"event": "coordinator_settings_write"', self.output.getvalue())
            item = reads.pop(0)
            if isinstance(item, Exception):
                raise item
            return item
        with contextlib.redirect_stdout(self.output), \
                patch.object(ops, "request_api", side_effect=error, return_value=(write, None)) as request, \
                patch.object(ops, "read", side_effect=read_effect) as read, \
                patch.object(ops.time, "sleep") as sleep:
            self.request, self.read, self.sleep = request, read, sleep
            return ops.update_variables(self.bindings, self.replacements, "token", None)

    def events(self):
        return [json.loads(line) for line in self.output.getvalue().splitlines()]

    def test_immediate_match_one_write_and_complete_inheritance(self):
        result = self.run_update([(OK, {"bindings": self.after})])
        self.assertEqual(result["state"], "verified_clean")
        self.assertEqual(result["write"], OK)
        self.assertEqual(result["readback_attempts"], 1)
        self.request.assert_called_once()
        self.read.assert_called_once()
        self.sleep.assert_not_called()
        sent = self.request.call_args.args[3]["bindings"]
        self.assertEqual(sent[2:], [{"name": b["name"], "type": "inherit"} for b in self.bindings[2:]])
        self.assertNotIn("never-log-this", self.output.getvalue())

    def test_stale_read_reconciles_without_repeating_patch(self):
        result = self.run_update([(OK, {"bindings": self.bindings}), (OK, {"bindings": self.after})])
        self.assertEqual(result["readback_attempts"], 2)
        self.request.assert_called_once()
        self.assertEqual(self.read.call_count, 2)
        self.sleep.assert_called_once_with(1)
        self.assertTrue(self.events()[1]["differences"])
        self.assertEqual(self.events()[2]["differences"], [])
        self.assertNotIn("[registered]", self.output.getvalue())

    def test_persistent_unrelated_binding_change_fails_with_receipts(self):
        changed = copy.deepcopy(self.after)
        changed[-1]["service"] = "unapproved-target"
        with self.assertRaisesRegex(RuntimeError, "after 3 GETs"):
            self.run_update([(OK, {"bindings": changed})] * 3)
        self.request.assert_called_once()
        self.assertEqual(self.read.call_count, 3)
        self.assertEqual([c.args for c in self.sleep.call_args_list], [(1,), (2,)])
        self.assertEqual(self.events()[-1]["differences"], [{"name": "SERVICE", "fields": ["service"]}])
        self.assertNotIn("unapproved-target", self.output.getvalue())
        self.assertEqual(self.events()[0]["receipt"], OK)

    def test_refused_patch_never_passes_even_if_readback_matches(self):
        with self.assertRaisesRegex(RuntimeError, "write unconfirmed"):
            self.run_update([(OK, {"bindings": self.after})], write=DENIED)
        self.request.assert_called_once()
        self.read.assert_called_once()
        self.assertEqual(self.events()[0]["receipt"], DENIED)

    def test_uncertain_patch_never_retried_or_reported_verified(self):
        with self.assertRaisesRegex(RuntimeError, "write unconfirmed"):
            self.run_update([(OK, {"bindings": self.after})], error=TimeoutError("sensitive token"))
        self.request.assert_called_once()
        self.read.assert_called_once()
        self.assertEqual(self.events()[0]["error_type"], "TimeoutError")
        self.assertNotIn("sensitive token", self.output.getvalue())

    def test_read_transport_failure_preserves_receipt_and_retries_get_only(self):
        result = self.run_update([TimeoutError("sensitive response"), (OK, {"bindings": self.after})])
        self.assertEqual(result["readback_attempts"], 2)
        self.request.assert_called_once()
        self.assertEqual(self.events()[1]["error_type"], "TimeoutError")
        self.assertNotIn("sensitive response", self.output.getvalue())

    def test_unavailable_reads_are_bounded(self):
        with self.assertRaisesRegex(RuntimeError, "after 3 GETs"):
            self.run_update([(DENIED, None)] * 3)
        self.assertEqual(self.read.call_count, 3)
        self.request.assert_called_once()
        self.assertEqual(self.events()[-1]["receipt"], DENIED)

    def test_duplicate_inventory_never_passes(self):
        duplicate = self.after + [self.after[0]]
        with self.assertRaisesRegex(RuntimeError, "after 3 GETs"):
            self.run_update([(OK, {"bindings": duplicate})] * 3)
        self.assertEqual(self.events()[-1]["differences"][0]["fields"], ["duplicate_names"])

    def test_secret_field_difference_is_detected_without_value_leak(self):
        changed = copy.deepcopy(self.after)
        changed[3]["opaque"] = "different-secret"
        with self.assertRaises(RuntimeError):
            self.run_update([(OK, {"bindings": changed})] * 3)
        self.assertEqual(self.events()[-1]["differences"], [{"name": "SECRET", "fields": ["opaque"]}])
        self.assertNotIn("different-secret", self.output.getvalue())
        self.assertNotIn("never-log-this", self.output.getvalue())

    def test_already_clean_validates_native_result_without_write(self):
        job = ops.STAGING_TEXT_FRESH_JOB
        instance = {"status": "complete", "output": {
            **job, "state": "verified", "evidence": {
                "restored": True, "originalSha256": "original", "restoredSha256": "original"},
            "projection": {"taskId": job["taskId"], "commentId": "stored-result"}}}
        with patch.object(ops, "request_api") as request:
            result = ops.cleanup_staging_text({"bindings": self.after}, instance,
                                              {"job": job}, "token", None)
            self.assertEqual(result, {"state": "already_clean", "write_performed": False})
            request.assert_not_called()
            instance["output"]["evidence"]["restoredSha256"] = "wrong"
            with self.assertRaisesRegex(RuntimeError, "restoration"):
                ops.cleanup_staging_text({"bindings": self.after}, instance, {"job": job}, "token", None)
            request.assert_not_called()


if __name__ == "__main__":
    unittest.main()
