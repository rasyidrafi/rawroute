import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { migrateModelReasoningCapability } from "../../scripts/migrations/model-reasoning-capability"

let directory = ""
afterEach(() => { if (directory) rmSync(directory, { recursive: true, force: true }) })

test("preview and backed-up apply remove only obsolete model fields", () => {
  directory = mkdtempSync(join(tmpdir(), "reasoning-migration-"))
  const file = join(directory, "db")
  const db = new Database(file)
  db.run("CREATE TABLE rawroute_documents(path TEXT PRIMARY KEY, collection_path TEXT, document_id TEXT, data TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)")
  const model = { reasoningCapability: { mode: "enabled", supportedEfforts: ["low"] }, supportedEfforts: ["high"], requestDefaults: { reasoning: { mode: "override", effort: "low" } }, pricing: { cost: 10 }, nested: { reasoningCapability: "keep" } }
  const disabled = { reasoningCapability: { mode: "disabled" }, pricing: { cost: 20 } }
  const collections = ["rawroute_workspaces/a/providers/p/models", "rawroute_workspaces/b/providers/q/models", "rawroute_workspaces/a/providers/p/models/m/history", "rawroute_workspaces/a/modelPricingVersions", "rawroute_workspaces/a/providers/p/other"]
  for (const collection of collections) db.run("INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)", [`${collection}/m`, collection, "m", JSON.stringify(model)])
  db.run("INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)", [`${collections[0]}/disabled`, collections[0], "disabled", JSON.stringify(disabled)])
  db.close()
  const before = readFileSync(file)
  expect(migrateModelReasoningCapability(file)).toEqual({ applied: false, required: true, changedDocuments: 3 })
  expect(readFileSync(file)).toEqual(before)
  expect(() => migrateModelReasoningCapability(file, { apply: true })).toThrow("Stop all writers")
  const backup = join(directory, "backup")
  expect(migrateModelReasoningCapability(file, { apply: true, writersStopped: true, backup })).toMatchObject({ applied: true, required: false, changedDocuments: 3 })
  const result = new Database(file, { readonly: true }); const copy = new Database(backup, { readonly: true })
  const query = (database: Database) => database.query<{ collection_path: string; document_id: string; data: string }, []>("SELECT collection_path,document_id,data FROM rawroute_documents ORDER BY path").all()
  for (const row of query(result)) {
    const value = JSON.parse(row.data)
    if (row.document_id === "disabled") expect(value).toEqual({ pricing: disabled.pricing })
    else if (collections.indexOf(row.collection_path) < 2) expect(value).toEqual({ requestDefaults: model.requestDefaults, pricing: model.pricing, nested: model.nested })
    else expect(value).toEqual(model)
  }
  expect(query(copy).every(row => JSON.stringify(JSON.parse(row.data)) === JSON.stringify(row.document_id === "disabled" ? disabled : model))).toBe(true)
  result.close(); copy.close()
  expect(migrateModelReasoningCapability(file, { apply: true, writersStopped: true, backup })).toEqual({ applied: false, required: false, changedDocuments: 0 })
})
