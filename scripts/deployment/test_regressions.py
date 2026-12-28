"""Offline deployment regressions; no container engine is contacted."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import migrate_external_volume as migration
import redeploy


class RegressionTests(unittest.TestCase):
    def test_committed_export_includes_pinned_rosetta(self):
        class GitRunner:
            def run(self, *args):
                return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

            def text(self, *args):
                return self.run(*args).stdout.decode().strip()

        deployment = SimpleNamespace(runner=GitRunner(), m={"revision": "HEAD"})
        with tempfile.TemporaryDirectory() as directory:
            redeploy.Deployment.export_source(deployment, directory)
            self.assertTrue((Path(directory) / "vendor/rosetta-ai/src/index.ts").is_file())

    def test_candidate_requires_consecutive_successes_and_always_cleans_up(self):
        for statuses, expected in [([0, 0, 1, 0, 0, 0], 6), ([0, 0, 1] * 20, 60)]:
            calls = []
            def run(*args, **kwargs):
                calls.append(args)
                return SimpleNamespace(returncode=statuses.pop(0)) if "exec" in args else None
            with patch.object(migration.time, "sleep"):
                if expected == 60:
                    with self.assertRaises(migration.Failure):
                        migration.check_candidate_readiness(SimpleNamespace(run=run), "candidate")
                else:
                    migration.check_candidate_readiness(SimpleNamespace(run=run), "candidate")
            self.assertEqual(len(calls), expected + 1)
            self.assertEqual(calls[-1], ("docker", "rm", "--force", "candidate"))

    def test_executor_quadlet_health_uses_bun_and_executor_endpoint(self):
        unit = (redeploy.ROOT / "deploy/podman/rawroute-executor.container").read_text()
        command = json.loads(next(line.split("=", 1)[1] for line in unit.splitlines() if line.startswith("HealthCmd=")))
        self.assertEqual(command[:2], ["bun", "-e"])
        self.assertIn("http://127.0.0.1:4788/api/health", command[2])
        self.assertIn("process.exit(r.ok?0:1)", command[2])
