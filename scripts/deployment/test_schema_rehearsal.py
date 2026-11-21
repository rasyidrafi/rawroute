"""Opt-in Docker rehearsal; uses only randomly named disposable resources.

Run after `bun run build` with RAWROUTE_TEST_BASE_IMAGE set to a local Bun-based
RawRoute runner image. The candidate image contains the current built dist only.
"""
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import time
import unittest
from types import SimpleNamespace

from usage_upgrade import convert_schemas


class Runner:
    def __init__(self):
        self.calls = []

    def run(self, *args, timeout=300):
        self.calls.append(args)
        result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
        if result.returncode:
            raise RuntimeError(f"{args}: {result.stderr.decode(errors='replace')}")
        return result


@unittest.skipUnless(os.environ.get("RAWROUTE_TEST_BASE_IMAGE"), "set RAWROUTE_TEST_BASE_IMAGE for disposable Docker rehearsal")
class SchemaRehearsal(unittest.TestCase):
    def test_ordered_preview_copy_apply_and_candidate_health(self):
        root = Path(__file__).resolve().parents[2]
        token = secrets.token_hex(12)
        image = f"rawroute-schema-test:{token}"
        source, target, container = (f"rawroute-schema-test-{token}-{name}" for name in ("source", "target", "app"))
        runner = Runner()
        run = runner.run
        with tempfile.TemporaryDirectory(prefix="rawroute-schema-rehearsal-") as directory:
            temporary = Path(directory)
            catalog = temporary / "catalog.json"
            catalog.write_text(json.dumps({"openai": {"models": {"astra": {"cost": {"text": {"input": {"price": 10}, "output": {"price": 50}}, "multipliers": [{"when": {"service_tier": {"equals": "priority"}}, "factor": 2}]}}}}}))
            dockerfile = temporary / "Dockerfile"
            dockerfile.write_text(f"FROM {os.environ['RAWROUTE_TEST_BASE_IMAGE']}\nCOPY --chown=bun:bun dist/ /app/dist/\n")
            shutil.copytree(root / "dist", temporary / "dist")
            adapter = SimpleNamespace(runner=runner, m={"transaction": token, "new_image": image, "helper": "schema-helper-" + token}, save=lambda **_: None)
            def volume_command(volume, program):
                return run("docker", "run", "--rm", "--network", "none", "--user", "0", "--mount", f"type=volume,src={volume},dst=/data,volume-nocopy", "--entrypoint", "bun", image, "-e", program).stdout.decode().strip()
            def copy_volume(src, dst):
                run("docker", "run", "--rm", "--network", "none", "--user", "0", "--mount", f"type=volume,src={src},dst=/src,volume-nocopy,readonly", "--mount", f"type=volume,src={dst},dst=/dst,volume-nocopy", "--entrypoint", "sh", image, "-ec", "cp -a /src/. /dst/")
            def start_and_check(volume):
                run("docker", "run", "-d", "--name", container, "--network", "none", "--env", "TIMEZONE=UTC", "--mount", f"type=volume,src={volume},dst=/data,volume-nocopy", image)
                try:
                    for _ in range(60):
                        result = subprocess.run(["docker", "exec", container, "bun", "-e", "fetch('http://127.0.0.1:8080/api/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"], capture_output=True)
                        if result.returncode == 0:
                            break
                        time.sleep(1)
                    else:
                        self.fail(subprocess.run(["docker", "logs", container], capture_output=True, text=True).stderr)
                finally:
                    run("docker", "rm", "-f", container)
            try:
                run("docker", "build", "-q", "-t", image, "-f", str(dockerfile), str(temporary))
                for volume in (source, target):
                    run("docker", "volume", "create", volume)
                    volume_command(volume, "require('node:fs').chmodSync('/data',0o777)")
                start_and_check(source)
                fixture = """
import {Database} from 'bun:sqlite';
const db=new Database('/data/rawroute.sqlite');
db.run('DROP INDEX rawroute_documents_request_scope_idx'); db.run('DROP TABLE ai_service_tier_schema'); db.run('DROP TABLE ai_model_owned_pricing_schema');
const put=(c,id,v)=>db.run('INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)',[`rawroute_workspaces/w/${c}/${id}`,`rawroute_workspaces/w/${c}`,id,JSON.stringify(v)]);
put('providers/p/models','a',{id:'a',providerId:'p',gatewayModelId:'p/a'});
put('modelPricingGroups','g',{id:'g',memberModelIds:['a'],canonicalSource:'models.dev',canonicalModelId:'openai/astra',canonicalProvider:'openai'});
put('modelPricingVersions','v',{id:'v',groupId:'g',version:1,effectiveAt:'2020-01-01T00:00:00.000Z',createdAt:'2020-01-01T00:00:00.000Z',updatedAt:'2020-01-01T00:00:00.000Z',inputMicrosPerMillion:123,outputMicrosPerMillion:456,cacheReadMicrosPerMillion:0,cacheCreationMicrosPerMillion:0,contextTiers:[]}); db.close();
"""
                volume_command(source, fixture)
                digest = "const {createHash}=require('node:crypto');console.log(createHash('sha256').update(require('node:fs').readFileSync('/data/rawroute.sqlite')).digest('hex'))"
                before = volume_command(source, digest)
                convert_schemas(adapter, source, str(catalog), preview_only=True)
                self.assertEqual(volume_command(source, digest), before)
                scratch = next(call[-1] for call in runner.calls if call[:3] == ("docker", "volume", "create") and call[-1] not in (source, target))
                self.assertNotEqual(subprocess.run(["docker", "volume", "inspect", scratch], capture_output=True).returncode, 0)
                copy_volume(source, target)
                convert_schemas(adapter, target, str(catalog), production=False)
                result = json.loads(volume_command(target, """
import {Database} from 'bun:sqlite'; const db=new Database('/data/rawroute.sqlite',{readonly:true});
console.log(JSON.stringify(db.query("SELECT data FROM rawroute_documents WHERE collection_path LIKE '%/modelOwnedPricingVersions'").all().map(x=>JSON.parse(x.data)))); db.close();
"""))
                self.assertEqual(len(result), 2)
                self.assertTrue(any(any(t["serviceTier"] == "priority" for t in row["serviceTiers"]) for row in result))
                self.assertEqual(volume_command(source, digest), before)
                start_and_check(target)
                # Exercise the other deployment consumer of the build-root change.
                prediction = run("docker", "run", "--rm", "--network", "none", "--mount", f"type=volume,src={target},dst=/data,volume-nocopy", "--entrypoint", "bun", image, "run", "--no-env-file", "predict-missing-usage-cost.js", "--sqlite", "/data/rawroute.sqlite", "--timezone", "UTC", "--from=2020-01-01T00:00:00.000Z", "--to=2020-01-02T00:00:00.000Z")
                self.assertIn("eventCostDeltaMicros", json.loads(prediction.stdout))
                # An unmappable group must fail preview without changing its source.
                volume_command(source, """
import {Database} from 'bun:sqlite'; const db=new Database('/data/rawroute.sqlite');
db.run("UPDATE rawroute_documents SET data=json_set(data,'$.memberModelIds',json('[\\\"missing\\\"]')) WHERE document_id='g'"); db.close();
""")
                invalid = volume_command(source, digest)
                with self.assertRaisesRegex(RuntimeError, "Group member not found"):
                    convert_schemas(adapter, source, str(catalog), preview_only=True)
                self.assertEqual(volume_command(source, digest), invalid)
                previews = [call[-1] for call in runner.calls if call[:3] == ("docker", "volume", "create") and call[-1] not in (source, target)]
                self.assertEqual(len(previews), 2)
                for preview in previews:
                    self.assertNotEqual(subprocess.run(["docker", "volume", "inspect", preview], capture_output=True).returncode, 0)
            finally:
                subprocess.run(["docker", "rm", "-f", container], capture_output=True)
                for volume in (source, target):
                    subprocess.run(["docker", "volume", "rm", volume], capture_output=True)
                subprocess.run(["docker", "image", "rm", image], capture_output=True)
