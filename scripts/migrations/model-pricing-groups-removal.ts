import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { chmodSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import { collectionPrefix } from "@rawroute/platform/server/storage-config"

type Row = { path: string; collection_path: string; document_id: string; data: string }
type Update = { path: string; data: string }

/** Remove retired pricing-group documents and history fields while all writers are stopped. */
export function migrateModelPricingGroupsRemoval(file: string, options: { apply?: boolean; writersStopped?: boolean; backup?: string } = {}) {
  if (!file || !existsSync(file)) throw new Error("An explicit existing --sqlite path is required")
  if (options.apply && !options.writersStopped) throw new Error("Stop all writers and pass --writers-stopped before --apply")
  const database = new Database(file, options.apply ? { readwrite: true } : { readonly: true })
  try {
    if (!database.query("SELECT name FROM sqlite_master WHERE type='table' AND name='rawroute_documents'").get()) throw new Error("RawRoute document table is missing")
    const ownedMarker = database.query("SELECT name FROM sqlite_master WHERE type='table' AND name='ai_model_owned_pricing_schema'").get()
    if (!ownedMarker || database.query<{ version: number }, []>("SELECT version FROM ai_model_owned_pricing_schema WHERE id=1").get()?.version !== 1) {
      throw new Error("Run model-owned-pricing offline migration first")
    }
    const markerTable = database.query("SELECT name FROM sqlite_master WHERE type='table' AND name='ai_model_pricing_groups_removal_schema'").get()
    if (markerTable) {
      if (database.query<{ version: number }, []>("SELECT version FROM ai_model_pricing_groups_removal_schema WHERE id=1").get()?.version !== 1) throw new Error("Unsupported model pricing groups removal schema version")
      return { applied: false, required: false, changedDocuments: 0 }
    }
    if (options.apply) {
      database.run("PRAGMA busy_timeout = 0")
      database.run("PRAGMA locking_mode = EXCLUSIVE")
      database.run("BEGIN EXCLUSIVE")
      database.run("COMMIT")
    }
    const root = `${collectionPrefix(database)}_workspaces/`
    const paths = (suffix: string) => database.query<{ path: string }, [number, string, string]>(
      "SELECT path FROM rawroute_documents WHERE substr(collection_path,1,?)=? AND collection_path GLOB ? ORDER BY path",
    ).all(root.length, root, `*/${suffix}`).map(row => row.path)
    const rows = (suffix: string) => database.query<Row, [number, string, string]>(
      "SELECT path, collection_path, document_id, data FROM rawroute_documents WHERE substr(collection_path,1,?)=? AND collection_path GLOB ? ORDER BY path",
    ).all(root.length, root, `*/${suffix}`)

    const deletedGroups = paths("modelPricingGroups")
    const deletedVersions = paths("modelPricingVersions")
    const deletedEventOwnership = paths("modelPricingEventOwnership")
    const deletePaths = [...deletedGroups, ...deletedVersions, ...deletedEventOwnership]
    const keptJobs = new Set<string>()
    const jobUpdates: Update[] = []
    const deletedLegacyJobs: string[] = []
    for (const row of rows("modelPricingJobs")) {
      let job: Record<string, unknown>
      try { job = JSON.parse(row.data) as Record<string, unknown> } catch { throw new Error(`Invalid model pricing job: ${row.path}`) }
      if (!job || typeof job !== "object" || Array.isArray(job)) throw new Error(`Invalid model pricing job: ${row.path}`)
      const groupId = job.groupId
      const hasLegacyGroup = groupId !== undefined && groupId !== null && groupId !== ""
      const hasModel = typeof job.modelId === "string" && job.modelId.trim().length > 0
      if (hasLegacyGroup || !hasModel) {
        deletedLegacyJobs.push(row.path)
        deletePaths.push(row.path)
        continue
      }
      keptJobs.add(row.document_id)
      if (Object.prototype.hasOwnProperty.call(job, "groupId")) {
        delete job.groupId
        jobUpdates.push({ path: row.path, data: JSON.stringify(job) })
      }
    }
    const deletedManifests: string[] = []
    for (const row of rows("modelPricingJobManifests")) {
      let manifest: unknown
      try { manifest = JSON.parse(row.data) } catch { throw new Error(`Invalid model pricing manifest: ${row.path}`) }
      const kind = manifest && typeof manifest === "object" && !Array.isArray(manifest) ? (manifest as { kind?: unknown }).kind : undefined
      if (kind !== "model" || !keptJobs.has(row.document_id)) {
        deletedManifests.push(row.path)
        deletePaths.push(row.path)
      }
    }
    const updatedUsageEvents = database.query<{ count: number }, [number, string]>(
      "SELECT COUNT(*) AS count FROM rawroute_documents WHERE substr(collection_path,1,?)=? AND collection_path GLOB '*/usageEvents' AND json_type(data,'$.pricingGroupId') IS NOT NULL",
    ).get(root.length, root)!.count
    const history = database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_projection_history'").get()
    if (history && database.query("SELECT 1 FROM rawroute_documents WHERE substr(collection_path,1,?)=? AND collection_path GLOB '*/usageEvents' AND json_type(data,'$.pricingGroupId') IS NOT NULL AND path IN (SELECT sourcePath FROM usage_projection_history WHERE reason IN ('invalid-raw-completion', 'noncanonical-raw-completion')) LIMIT 1").get(root.length, root)) {
      throw new Error("Unresolved raw history requires offline operator review before backfill")
    }
    const changedDocuments = deletePaths.length + jobUpdates.length + updatedUsageEvents
    const report = {
      applied: false,
      required: changedDocuments > 0,
      changedDocuments,
      deletedGroups: deletedGroups.length,
      deletedVersions: deletedVersions.length,
      deletedEventOwnership: deletedEventOwnership.length,
      deletedLegacyJobs: deletedLegacyJobs.length,
      deletedManifests: deletedManifests.length,
      updatedJobs: jobUpdates.length,
      updatedUsageEvents,
    }
    if (!options.apply || !changedDocuments) return report

    const backup = resolve(options.backup || `${file}.before-model-pricing-groups-removal`)
    if (backup === resolve(file) || existsSync(backup)) throw new Error("Refusing to overwrite source or backup")
    const digest = (source: Database) => {
      const hash = createHash("sha256")
      const statement = source.query<Row, []>("SELECT path, collection_path, document_id, data FROM rawroute_documents ORDER BY path")
      try {
        for (const row of statement.iterate()) {
          hash.update(row.path); hash.update("\0")
          hash.update(row.collection_path); hash.update("\0")
          hash.update(row.document_id); hash.update("\0")
          hash.update(row.data); hash.update("\0")
        }
      } finally { statement.finalize() }
      return hash.digest("hex")
    }
    const sourceDigest = digest(database)
    database.run("VACUUM INTO ?", [backup]); chmodSync(backup, 0o600)
    const copy = new Database(backup, { readonly: true })
    try {
      if (copy.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check !== "ok" || digest(copy) !== sourceDigest) throw new Error("Backup validation failed")
    } finally { copy.close() }
    database.transaction(() => {
      const remove = database.prepare("DELETE FROM rawroute_documents WHERE path = ?")
      const update = database.prepare("UPDATE rawroute_documents SET data = ?, updated_at = CURRENT_TIMESTAMP WHERE path = ?")
      try {
        for (const path of deletePaths) remove.run(path)
        for (const row of jobUpdates) update.run(row.data, row.path)
        database.run(
          "UPDATE rawroute_documents SET data = json_remove(data, '$.pricingGroupId'), updated_at = CURRENT_TIMESTAMP WHERE substr(collection_path,1,?)=? AND collection_path GLOB '*/usageEvents' AND json_type(data,'$.pricingGroupId') IS NOT NULL",
          [root.length, root],
        )
        database.run("CREATE TABLE ai_model_pricing_groups_removal_schema(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL)")
        database.run("INSERT INTO ai_model_pricing_groups_removal_schema VALUES(1,1)")
      } finally { remove.finalize(); update.finalize() }
    }).exclusive()
    return { ...report, applied: true, required: false, backup }
  } finally { database.close() }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const value = (flag: string) => args[args.indexOf(flag) + 1]
  if (!args.includes("--sqlite") || !value("--sqlite") || value("--sqlite")!.startsWith("--")) throw new Error("Required: --sqlite <stopped database>; optional --apply --writers-stopped --backup <new file>")
  if (args.includes("--backup") && (!value("--backup") || value("--backup")!.startsWith("--"))) throw new Error("--backup requires a new file")
  console.log(JSON.stringify(migrateModelPricingGroupsRemoval(value("--sqlite")!, { apply: args.includes("--apply"), writersStopped: args.includes("--writers-stopped"), backup: args.includes("--backup") ? value("--backup") : undefined }), null, 2))
}
