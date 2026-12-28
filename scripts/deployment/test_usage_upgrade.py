"""Report validation and durable apply ordering; no Docker commands are executed."""
import copy
import json
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from usage_upgrade import convert


class ConversionTests(unittest.TestCase):
    def run_conversion(self, mutate=None, uncertain=False, uncovered=False):
        before = {"classifications": [{"financialState": "unknown" if uncertain else "known"}],
                  "plannedDigest": "projection", "sourceDigest": "original", "sourceDocuments": 1,
                  "rawDocuments": 1, "copiedRawDocuments": 1, "buckets": 2,
                  "workspaceTotals": {"default": {"requests": 1, "financialCoveredRequests": 0 if uncovered else 1}}, "workspaceDailySums": {"default": 1}, "unchanged": False}
        after = {**copy.deepcopy(before), "sourceDocuments": 2, "copiedRawDocuments": 0, "unchanged": True}
        if mutate:
            mutate(after)
        reports = iter([before, before, after])
        calls = []
        with tempfile.TemporaryDirectory() as directory:
            d = SimpleNamespace(directory=Path(directory), m={"helper": "test-helper", "transaction": "test", "new_image": "test-image"})
            def save(**changes):
                d.m.update(changes)
            d.save = save
            def run(*args, **_):
                calls.append(args)
                self.assertEqual(args[args.index("--network") + 1], "none")
                if "--apply" in args:
                    self.assertTrue(d.m["data_may_changed"])
                    self.assertIn("--writers-stopped", args)
                return subprocess.CompletedProcess(args, 0, json.dumps(next(reports)).encode(), b"")
            d.runner = SimpleNamespace(run=run)
            try:
                return convert(d, "test-volume", "UTC")
            finally:
                for path in Path(directory).glob("*.json"):
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
                if uncertain or uncovered:
                    self.assertEqual(len(calls), 1)
                    self.assertNotIn("data_may_changed", d.m)

    def test_success_and_durable_intent(self):
        self.assertTrue(self.run_conversion()["unchanged"])

    def test_uncertainty_aborts_before_apply(self):
        with self.assertRaisesRegex(ValueError, "uncertain"):
            self.run_conversion(uncertain=True)

    def test_uncovered_canonical_history_aborts_before_apply(self):
        with self.assertRaisesRegex(ValueError, "uncertain"):
            self.run_conversion(uncovered=True)

    def test_non_idempotent_preview_rejected(self):
        with self.assertRaisesRegex(ValueError, "idempotent"):
            self.run_conversion(lambda report: report.update(unchanged=False))

    def test_source_loss_rejected(self):
        with self.assertRaisesRegex(ValueError, "source count"):
            self.run_conversion(lambda report: report.update(sourceDocuments=1))

    def test_projection_change_rejected(self):
        with self.assertRaisesRegex(ValueError, "mismatch"):
            self.run_conversion(lambda report: report.update(plannedDigest="different"))


if __name__ == "__main__":
    unittest.main()

class SchemaConversionTests(unittest.TestCase):
    def test_preview_uses_and_removes_disposable_volume(self):
        from usage_upgrade import convert_schemas
        calls = []
        converted = set()
        d = SimpleNamespace(m={"transaction": "test", "new_image": "image", "helper": "test-helper"}, save=lambda **_: self.fail("production intent"))
        def run(*args, **_kwargs):
            calls.append(args)
            if "migrations/" in " ".join(args):
                name = next(arg for arg in args if arg.startswith("migrations/"))
                if "--apply" in args:
                    converted.add(name)
                return subprocess.CompletedProcess(args, 0, json.dumps({"required": name not in converted, "applied": "--apply" in args}).encode(), b"")
            return subprocess.CompletedProcess(args, 0, b"", b"")
        d.runner = SimpleNamespace(run=run)
        convert_schemas(d, "source", "/catalog", preview_only=True)
        scratch = calls[0][-1]
        self.assertEqual(calls[-1], ("docker", "volume", "rm", scratch))
        self.assertIn("src=source,dst=/src,volume-nocopy,readonly", " ".join(calls[1]))
        for call in calls[2:-1]:
            self.assertIn(f"src={scratch},dst=/data", " ".join(call))
        for call in calls[1:-1]:
            self.assertEqual(call[call.index("--name") + 1], "test-helper")
            self.assertEqual(call[call.index("--label") + 1], "local.rawroute.redeploy=test")

    def test_preview_removes_copy_after_failure(self):
        from usage_upgrade import convert_schemas
        calls = []
        d = SimpleNamespace(m={"transaction": "test", "new_image": "image", "helper": "test-helper"})
        def run(*args, **_kwargs):
            calls.append(args)
            if "cp -a /src/. /dst/" in args:
                raise ValueError("copy failed")
            return subprocess.CompletedProcess(args, 0, b"", b"")
        d.runner = SimpleNamespace(run=run)
        with self.assertRaisesRegex(ValueError, "copy failed"):
            convert_schemas(d, "source", "/catalog", preview_only=True)
        self.assertEqual(calls[-1][:3], ("docker", "volume", "rm"))

    def test_preview_apply_validation_and_intent(self):
        from usage_upgrade import convert_schemas
        calls = []
        reports = iter([{"required": True}, {"applied": True, "required": False}, {"required": False}] * 7)
        d = SimpleNamespace(m={"transaction": "test", "new_image": "image", "helper": "test-helper"})
        d.save = lambda **changes: d.m.update(changes)
        def run(*args, **_kwargs):
            calls.append(args)
            if "--apply" in args:
                self.assertTrue(d.m["data_may_changed"])
            return subprocess.CompletedProcess(args, 0, json.dumps(next(reports)).encode(), b"")
        d.runner = SimpleNamespace(run=run)
        convert_schemas(d, "volume", "/catalog")
        for call in calls:
            self.assertEqual(call[call.index("--name") + 1], "test-helper")
            self.assertEqual(call[call.index("--label") + 1], "local.rawroute.redeploy=test")
        self.assertEqual(["--apply" in call for call in calls], [False, True, False] * 7)
        self.assertIn("migrations/request-log-groups.js", calls[0])
        self.assertIn("migrations/service-tier-pricing.js", calls[3])
        self.assertIn("migrations/model-owned-pricing.js", calls[6])
        self.assertIn("migrations/model-pricing-groups-removal.js", calls[9])
        self.assertIn("migrations/model-reasoning-capability.js", calls[12])
        self.assertIn("migrations/model-share-conditions.js", calls[18])

    def test_failed_validation_does_not_succeed(self):
        from usage_upgrade import convert_schemas
        reports = iter([{"required": True}, {"applied": True, "required": False}, {"required": True}])
        d = SimpleNamespace(m={"transaction": "test", "new_image": "image", "helper": "test-helper"}, save=lambda **_: None)
        d.runner = SimpleNamespace(run=lambda *args, **kwargs: subprocess.CompletedProcess(args, 0, json.dumps(next(reports)).encode(), b""))
        with self.assertRaisesRegex(ValueError, "did not validate"):
            convert_schemas(d, "volume", "/catalog")
