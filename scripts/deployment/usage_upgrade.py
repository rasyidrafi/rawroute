"""Offline candidate-image conversion used by the machine-local deploy transaction."""

import json
import os
import secrets


def convert(deployment, volume, timezone, report_name="usage", *, preview_only=False):
    """Caller must stop writers and durably record restoration intent before apply."""
    d = deployment
    from_path = "/data/rawroute.sqlite"

    def invoke(name, apply=False):
        args = ["docker", "run", "--rm", "--name", d.m["helper"], "--label",
                f"local.rawroute.redeploy={d.m['transaction']}", "--network", "none",
                "--env", f"TIMEZONE={timezone}",
                "--mount", f"type=volume,src={volume},dst=/data,volume-nocopy" + (",readonly" if preview_only else ""),
                "--entrypoint", "bun", d.m["new_image"], "run", "--no-env-file",
                "migrations/usage-projection.js", "--sqlite", from_path, "--timezone", timezone]
        if apply:
            args += ["--apply", "--writers-stopped", "--backup", f"/data/.usage-before-{d.m['transaction']}.sqlite"]
        result = d.runner.run(*args, timeout=300)
        # Directory and umask are private; reports never go to the terminal.
        path = d.directory / f"{report_name}-{name}.json"
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(result.stdout)
        return json.loads(result.stdout)

    before = invoke("preview")
    # Conservative admission: even uncertainty outside active budgets needs review.
    # Never silently deploy a conversion which could disable budget admission.
    if (any(row["financialState"] != "known" for row in before["classifications"])
            or any(total["financialCoveredRequests"] != total["requests"] for total in before["workspaceTotals"].values())):
        raise ValueError("Financially uncertain history requires offline operator review; private report retained")
    if preview_only:
        return before
    if report_name == "usage":
        d.save(data_may_changed=True, phase="migration-intent")
    applied = invoke("apply", True)
    after = invoke("validated")
    if not after["unchanged"] or after["copiedRawDocuments"] != 0:
        raise ValueError("Migration second preview is not an idempotent no-op")
    for key in ("plannedDigest", "rawDocuments", "buckets", "workspaceTotals", "workspaceDailySums"):
        if before[key] != applied[key] or applied[key] != after[key]:
            raise ValueError(f"Migration validation mismatch: {key}")
    if after["sourceDocuments"] != before["sourceDocuments"] + before["copiedRawDocuments"]:
        raise ValueError("Migration source count changed unexpectedly")
    if not before["copiedRawDocuments"] and before["sourceDigest"] != after["sourceDigest"]:
        raise ValueError("Migration source digest changed unexpectedly")
    return after


def convert_codex_credentials(deployment, volume, report_name="codex-credentials", *, production=True):
    """Move mapped stopped CLIProxy Codex sessions into the workspace credential store."""
    d = deployment

    def invoke(name, apply=False):
        args = ["docker", "run", "--rm", "--name", d.m["helper"], "--label",
                f"local.rawroute.redeploy={d.m['transaction']}", "--network", "none",
                "--mount", f"type=volume,src={volume},dst=/data,volume-nocopy",
                "--entrypoint", "bun", d.m["new_image"], "run", "--no-env-file",
                "migrations/codex-credentials.js", "--sqlite", "/data/rawroute.sqlite",
                "--auth-dir", "/data/cliproxy/auth", "--config", "/data/cliproxy/config.yaml"]
        if apply:
            args += ["--apply", "--writers-stopped"]
        result = d.runner.run(*args, timeout=300)
        path = d.directory / f"{report_name}-{name}.json"
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(result.stdout)
        return json.loads(result.stdout)

    before = invoke("preview")
    if not before["required"]:
        return before
    if production:
        d.save(data_may_changed=True, phase="migration-intent")
    applied = invoke("apply", True)
    after = invoke("validated")
    if not applied["applied"] or applied["accounts"] != before["accounts"] or applied["resetRecords"] != before["resetRecords"]:
        raise ValueError("Codex credential migration result did not match its preview")
    if after["required"] or after["accounts"] or after["resetRecords"]:
        raise ValueError("Codex credential migration is not an idempotent no-op")
    return after


def convert_schemas(deployment, volume, catalog, *, production=True, preview_only=False):
    """Convert in order; preview on a disposable copy so later plans see earlier conversions."""
    d = deployment
    if preview_only:
        scratch = "rawroute-schema-preview-" + secrets.token_hex(12)
        d.runner.run("docker", "volume", "create", scratch, timeout=300)
        try:
            d.runner.run("docker", "run", "--rm", "--name", d.m["helper"], "--label",
                         f"local.rawroute.redeploy={d.m['transaction']}", "--network", "none", "--user", "0",
                         "--mount", f"type=volume,src={volume},dst=/src,volume-nocopy,readonly",
                         "--mount", f"type=volume,src={scratch},dst=/dst,volume-nocopy",
                         "--entrypoint", "sh", d.m["new_image"], "-ec", "cp -a /src/. /dst/", timeout=300)
            return convert_schemas(d, scratch, catalog, production=False)
        finally:
            d.runner.run("docker", "volume", "rm", scratch, timeout=300)
    for name in ("request-log-groups", "service-tier-pricing", "model-owned-pricing", "model-pricing-groups-removal", "model-reasoning-capability", "request-policies", "model-share-conditions"):
        def invoke(apply=False):
            args = ["docker", "run", "--rm", "--name", d.m["helper"], "--label",
                    f"local.rawroute.redeploy={d.m['transaction']}", "--network", "none", "--user", "0",
                    "--mount", f"type=volume,src={volume},dst=/data,volume-nocopy",
                    "--entrypoint", "bun"]
            if name == "service-tier-pricing":
                args += ["--mount", f"type=bind,src={catalog},dst=/catalog.json,readonly"]
            args += [d.m["new_image"], "run", "--no-env-file", f"migrations/{name}.js",
                     "--sqlite", "/data/rawroute.sqlite"]
            if name == "service-tier-pricing":
                args += ["--catalog", "/catalog.json"]
            if apply:
                args += ["--apply", "--writers-stopped", "--backup", f"/data/.{name}-before-{d.m['transaction']}.sqlite"]
            return json.loads(d.runner.run(*args, timeout=300).stdout)

        before = invoke()
        if before["required"]:
            if production:
                d.save(data_may_changed=True, phase="migration-intent")
            applied = invoke(True)
            if not applied["applied"] or applied["required"]:
                raise ValueError(f"{name} conversion did not apply")
        if invoke()["required"]:
            raise ValueError(f"{name} conversion did not validate")
