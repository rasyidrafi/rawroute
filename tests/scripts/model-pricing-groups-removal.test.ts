import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { migrateModelPricingGroupsRemoval } from "../../scripts/migrations/model-pricing-groups-removal"

let directory = ""
afterEach(() => { if (directory) rmSync(directory, { recursive: true, force: true }) })

function fixture() {
  directory = mkdtempSync(join(tmpdir(), "model-pricing-groups-removal-"))
  const file = join(directory, "db")
  const db = new Database(file)
  db.run("CREATE TABLE rawroute_documents(path TEXT PRIMARY KEY, collection_path TEXT, document_id TEXT, data TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)")
  db.run("CREATE TABLE ai_model_owned_pricing_schema(id INTEGER PRIMARY KEY, version INTEGER)")
  db.run("INSERT INTO ai_model_owned_pricing_schema VALUES(1,1)")
  const insert = (collection: string, id: string, value: unknown, workspace = "w") => db.run(
    "INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)",
    [`rawroute_workspaces/${workspace}/${collection}/${id}`, `rawroute_workspaces/${workspace}/${collection}`, id, JSON.stringify(value)],
  )
  return { file, db, insert }
}

function populate(insert: ReturnType<typeof fixture>["insert"]) {
  insert("providers/p/models", "a", { id: "a", gatewayModelId: "p/a" })
  insert("modelPricingGroups", "g1", { id: "g1", name: "Legacy", kind: "custom", memberModelIds: ["a"], excludedModelIds: [] })
  insert("modelPricingGroups", "g2", { id: "g2", name: "Empty legacy", memberModelIds: [] })
  insert("modelPricingVersions", "v1", { id: "v1", groupId: "g1", version: 1, effectiveAt: "2020-01-01T00:00:00.000Z", inputMicrosPerMillion: 10 })
  insert("modelPricingVersions", "v2", { id: "v2", groupId: "g2", version: 1, effectiveAt: "2020-01-01T00:00:00.000Z", inputMicrosPerMillion: 20 })
  insert("modelOwnedPricingVersions", "owned1", { id: "owned1", modelId: "a", version: 1, effectiveAt: "2020-01-01T00:00:00.000Z", inputMicrosPerMillion: 10, serviceTiers: [] })
  insert("modelOwnedPricingVersions", "owned2", { id: "owned2", modelId: "a", version: 2, effectiveAt: "2021-01-01T00:00:00.000Z", inputMicrosPerMillion: 15, serviceTiers: [] })
  insert("modelPricingJobs", "legacy1", { id: "legacy1", groupId: "g1", versionId: "v1", status: "completed", totalEvents: 1, processedEvents: 1, updatedAt: "2020-01-01T00:00:00.000Z" })
  insert("modelPricingJobs", "legacy2", { id: "legacy2", versionId: "v1", status: "completed", totalEvents: 1, processedEvents: 1, updatedAt: "2020-01-01T00:00:00.000Z" })
  insert("modelPricingJobs", "activeLegacy", { id: "activeLegacy", groupId: "g2", versionId: "v2", status: "queued", totalEvents: 0, processedEvents: 0, updatedAt: "2020-01-01T00:00:00.000Z" })
  insert("modelPricingJobs", "modern", { id: "modern", modelId: "a", groupId: "", versionId: "owned1", status: "completed", totalEvents: 1, processedEvents: 1, updatedAt: "2020-01-01T00:00:00.000Z" })
  insert("modelPricingJobs", "modernNoGroup", { id: "modernNoGroup", modelId: "a", versionId: "owned1", status: "completed", totalEvents: 1, processedEvents: 1, updatedAt: "2020-01-01T00:00:00.000Z" })
  insert("modelPricingJobs", "modernLegacyKind", { id: "modernLegacyKind", modelId: "a", versionId: "owned1", status: "completed", totalEvents: 0, processedEvents: 0, updatedAt: "2020-01-01T00:00:00.000Z" })
  const manifest = (modelId: string, versionId: string) => ({ kind: "model", frozenCutoff: "2020-01-01T00:00:00.000Z", frozenTargets: [], frozenVersions: [{ modelId, versionId }] })
  insert("modelPricingJobManifests", "modern", manifest("a", "owned1"))
  insert("modelPricingJobManifests", "modernNoGroup", manifest("a", "owned1"))
  insert("modelPricingJobManifests", "legacy1", { kind: "migrated", frozenCutoff: "2020-01-01T00:00:00.000Z", frozenTargets: [], frozenVersions: [{ modelId: "a", versionId: "owned1" }] })
  insert("modelPricingJobManifests", "activeLegacy", { kind: "migrated", frozenCutoff: "2020-01-01T00:00:00.000Z", frozenTargets: [], frozenVersions: [] })
  insert("modelPricingJobManifests", "modernLegacyKind", { kind: "migrated", frozenCutoff: "2020-01-01T00:00:00.000Z", frozenTargets: [], frozenVersions: [{ modelId: "a", versionId: "owned1" }] })
  insert("modelPricingEventOwnership", "own1", { pricingGroupId: "g1", pricingVersionId: "v1" })
  insert("modelPricingEventOwnership", "own2", { pricingGroupId: "g2", pricingVersionId: "v2" })
  insert("usageEvents", "u1", { id: "u1", providerModelId: "a", gatewayModelId: "p/a", pricingGroupId: "g1", pricingVersionId: "v1", costMicros: 10, completedAt: "2020-01-01T00:00:00.000Z" })
  insert("usageEvents", "u2", { id: "u2", providerModelId: "a", gatewayModelId: "p/a", costMicros: 20, completedAt: "2020-01-01T00:00:00.000Z" })
  insert("usageEvents", "u3", { id: "u3", providerModelId: "a", gatewayModelId: "p/a", pricingGroupId: "g2", costMicros: 30 }, "other")
  insert("usageRollups", "rollup", { id: "rollup", pricingGroupId: "keep-me" })
}

test("refuses to alter unresolved raw projection history", () => {
  const { file, db, insert } = fixture()
  insert("usageEvents", "bad", { pricingGroupId: "legacy", completedAt: "invalid" })
  db.run("CREATE TABLE usage_projection_history(sourcePath TEXT, reason TEXT)")
  db.run("INSERT INTO usage_projection_history VALUES ('rawroute_workspaces/w/usageEvents/bad', 'invalid-raw-completion')")
  db.close()
  expect(() => migrateModelPricingGroupsRemoval(file, { apply: true, writersStopped: true })).toThrow("Unresolved raw history")
  const check = new Database(file, { readonly: true })
  expect(JSON.parse(check.query<{ data: string }, []>("SELECT data FROM rawroute_documents").get()!.data).pricingGroupId).toBe("legacy")
  check.close()
})

const expectedPreview = {
  applied: false,
  required: true,
  changedDocuments: 15,
  deletedGroups: 2,
  deletedVersions: 2,
  deletedEventOwnership: 2,
  deletedLegacyJobs: 3,
  deletedManifests: 3,
  updatedJobs: 1,
  updatedUsageEvents: 2,
}

test("preview and verified transactional apply remove grouping data and retain model-owned history", () => {
  const { file, db, insert } = fixture()
  populate(insert)
  db.close()
  const before = readFileSync(file)
  expect(migrateModelPricingGroupsRemoval(file)).toEqual(expectedPreview)
  expect(readFileSync(file)).toEqual(before)
  expect(() => migrateModelPricingGroupsRemoval(file, { apply: true })).toThrow("Stop all writers")
  const backup = join(directory, "backup.sqlite")
  expect(migrateModelPricingGroupsRemoval(file, { apply: true, writersStopped: true, backup })).toMatchObject({ ...expectedPreview, applied: true, required: false, backup })
  expect(statSync(backup).mode & 0o777).toBe(0o600)

  const copy = new Database(backup, { readonly: true })
  try {
    expect(copy.query("SELECT COUNT(*) AS count FROM rawroute_documents WHERE collection_path LIKE '%/modelPricingGroups'").get()).toEqual({ count: 2 })
    expect(copy.query("SELECT name FROM sqlite_master WHERE name='ai_model_pricing_groups_removal_schema'").get()).toBeNull()
  } finally { copy.close() }

  const result = new Database(file, { readonly: true })
  try {
    expect(result.query("SELECT version FROM ai_model_pricing_groups_removal_schema").get()).toEqual({ version: 1 })
    expect(result.query("SELECT path FROM rawroute_documents WHERE collection_path LIKE '%/modelPricingGroups'").all()).toEqual([])
    expect(result.query("SELECT path FROM rawroute_documents WHERE collection_path LIKE '%/modelPricingVersions'").all()).toEqual([])
    expect(result.query("SELECT path FROM rawroute_documents WHERE collection_path LIKE '%/modelPricingEventOwnership'").all()).toEqual([])
    const owned = result.query<{ data: string }, []>("SELECT data FROM rawroute_documents WHERE collection_path LIKE '%/modelOwnedPricingVersions' ORDER BY document_id").all().map(row => JSON.parse(row.data))
    expect(owned).toEqual([
      { id: "owned1", modelId: "a", version: 1, effectiveAt: "2020-01-01T00:00:00.000Z", inputMicrosPerMillion: 10, serviceTiers: [] },
      { id: "owned2", modelId: "a", version: 2, effectiveAt: "2021-01-01T00:00:00.000Z", inputMicrosPerMillion: 15, serviceTiers: [] },
    ])
    const jobs = new Map(result.query<{ document_id: string; data: string }, []>("SELECT document_id, data FROM rawroute_documents WHERE collection_path LIKE '%/modelPricingJobs'").all().map(row => [row.document_id, JSON.parse(row.data)]))
    expect([...jobs.keys()].sort()).toEqual(["modern", "modernLegacyKind", "modernNoGroup"])
    expect(jobs.get("modern")).toEqual({ id: "modern", modelId: "a", versionId: "owned1", status: "completed", totalEvents: 1, processedEvents: 1, updatedAt: "2020-01-01T00:00:00.000Z" })
    expect(jobs.get("modernNoGroup")).not.toHaveProperty("groupId")
    const manifests = result.query<{ document_id: string }, []>("SELECT document_id FROM rawroute_documents WHERE collection_path LIKE '%/modelPricingJobManifests' ORDER BY document_id").all().map(row => row.document_id)
    expect(manifests).toEqual(["modern", "modernNoGroup"])
    const events = new Map(result.query<{ document_id: string; data: string }, []>("SELECT document_id, data FROM rawroute_documents WHERE collection_path LIKE '%/usageEvents'").all().map(row => [row.document_id, JSON.parse(row.data)]))
    expect(events.get("u1")).toEqual({ id: "u1", providerModelId: "a", gatewayModelId: "p/a", pricingVersionId: "v1", costMicros: 10, completedAt: "2020-01-01T00:00:00.000Z" })
    expect(events.get("u2")).toEqual({ id: "u2", providerModelId: "a", gatewayModelId: "p/a", costMicros: 20, completedAt: "2020-01-01T00:00:00.000Z" })
    expect(events.get("u3")).toEqual({ id: "u3", providerModelId: "a", gatewayModelId: "p/a", costMicros: 30 })
    expect(JSON.parse(result.query<{ data: string }, []>("SELECT data FROM rawroute_documents WHERE document_id='rollup'").get()!.data)).toEqual({ id: "rollup", pricingGroupId: "keep-me" })
    expect(JSON.parse(result.query<{ data: string }, []>("SELECT data FROM rawroute_documents WHERE collection_path LIKE '%/providers/p/models' AND document_id='a'").get()!.data)).toEqual({ id: "a", gatewayModelId: "p/a" })
  } finally { result.close() }
  expect(migrateModelPricingGroupsRemoval(file)).toEqual({ applied: false, required: false, changedDocuments: 0 })
  expect(migrateModelPricingGroupsRemoval(file, { apply: true, writersStopped: true, backup: join(directory, "unused") })).toEqual({ applied: false, required: false, changedDocuments: 0 })
})

test("refuses missing model-owned prerequisite, unsupported markers, and backup collisions", () => {
  const first = fixture()
  first.db.run("DROP TABLE ai_model_owned_pricing_schema")
  first.db.close()
  expect(() => migrateModelPricingGroupsRemoval(first.file)).toThrow("Run model-owned-pricing")

  const second = fixture()
  second.db.run("CREATE TABLE ai_model_pricing_groups_removal_schema(id INTEGER PRIMARY KEY, version INTEGER)")
  second.db.run("INSERT INTO ai_model_pricing_groups_removal_schema VALUES(1,2)")
  second.db.close()
  expect(() => migrateModelPricingGroupsRemoval(second.file)).toThrow("Unsupported")

  const third = fixture()
  populate(third.insert)
  third.db.close()
  const backup = join(directory, "existing.sqlite")
  writeFileSync(backup, "existing")
  const before = readFileSync(third.file)
  expect(() => migrateModelPricingGroupsRemoval(third.file, { apply: true, writersStopped: true, backup })).toThrow("Refusing to overwrite")
  expect(readFileSync(third.file)).toEqual(before)
  expect(readFileSync(backup)).toEqual(Buffer.from("existing"))
})

test("command line runs preview and stopped-writer apply", async () => {
  const { file, db, insert } = fixture()
  insert("modelPricingGroups", "g1", { id: "g1", memberModelIds: [] })
  db.close()
  const script = resolve("scripts/migrations/model-pricing-groups-removal.ts")
  const run = async (args: string[]) => {
    const child = Bun.spawn([process.execPath, script, ...args], { stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { stdout, stderr, exit }
  }
  const preview = await run(["--sqlite", file])
  expect(preview.exit).toBe(0)
  expect(JSON.parse(preview.stdout)).toMatchObject({ applied: false, required: true, deletedGroups: 1 })
  expect(existsSync(`${file}.before-model-pricing-groups-removal`)).toBe(false)
  const backup = join(directory, "cli-backup.sqlite")
  const applied = await run(["--sqlite", file, "--apply", "--writers-stopped", "--backup", backup])
  expect(applied.exit).toBe(0)
  expect(JSON.parse(applied.stdout)).toMatchObject({ applied: true, required: false, backup })
  expect(existsSync(backup)).toBe(true)
})
