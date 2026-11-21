import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { chmodSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import { collectionPrefix } from "@rawroute/platform/server/storage-config"

type Row = { path: string; collection_path: string; document_id: string; data: string }

/** Convert only provider model documents while all database writers are stopped. */
export function migrateModelReasoningCapability(file: string, options: { apply?: boolean; writersStopped?: boolean; backup?: string } = {}) {
  if (!file || !existsSync(file)) throw new Error("An explicit existing --sqlite path is required")
  if (options.apply && !options.writersStopped) throw new Error("Stop all writers and pass --writers-stopped before --apply")
  const database = new Database(file, options.apply ? { readwrite: true } : { readonly: true })
  try {
    if (options.apply) { database.run("PRAGMA busy_timeout = 0"); database.run("PRAGMA locking_mode = EXCLUSIVE"); database.run("BEGIN EXCLUSIVE"); database.run("COMMIT") }
    const root = `${collectionPrefix(database)}_workspaces/`
    const candidates = (source: Database) => source.query<Row, [number, string]>("SELECT path, collection_path, document_id, data FROM rawroute_documents WHERE substr(collection_path, 1, ?) = ? AND collection_path GLOB '*/providers/*/models' ORDER BY path").all(root.length, root)
    const rows = candidates(database)
    const writes = rows.flatMap(row => {
      if (!row.collection_path.startsWith(root) || !/^[^/]+\/providers\/[^/]+\/models$/.test(row.collection_path.slice(root.length))) return []
      const model = JSON.parse(row.data)
      if (!Object.hasOwn(model, "reasoningCapability") && !Object.hasOwn(model, "supportedEfforts")) return []
      delete model.reasoningCapability
      delete model.supportedEfforts
      return [{ path: row.path, data: JSON.stringify(model) }]
    })
    const report = { applied: false, required: writes.length > 0, changedDocuments: writes.length }
    if (!options.apply || !writes.length) return report
    const backup = resolve(options.backup || `${file}.before-model-reasoning-capability`)
    if (backup === resolve(file) || existsSync(backup)) throw new Error("Refusing to overwrite source or backup")
    const digest = (value: Row[]) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
    database.run("VACUUM INTO ?", [backup]); chmodSync(backup, 0o600)
    const copy = new Database(backup, { readonly: true })
    try {
      if (copy.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check !== "ok" || digest(candidates(copy)) !== digest(rows)) throw new Error("Backup validation failed")
    } finally { copy.close() }
    database.transaction(() => {
      for (const row of writes) database.run("UPDATE rawroute_documents SET data = ?, updated_at = CURRENT_TIMESTAMP WHERE path = ?", [row.data, row.path])
    }).exclusive()
    return { ...report, applied: true, required: false, backup }
  } finally { database.close() }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const value = (flag: string) => args[args.indexOf(flag) + 1]
  if (!args.includes("--sqlite") || !value("--sqlite") || value("--sqlite")!.startsWith("--")) throw new Error("Required: --sqlite <stopped database>; optional --apply --writers-stopped --backup <new file>")
  if (args.includes("--backup") && (!value("--backup") || value("--backup")!.startsWith("--"))) throw new Error("--backup requires a new file")
  console.log(JSON.stringify(migrateModelReasoningCapability(value("--sqlite")!, { apply: args.includes("--apply"), writersStopped: args.includes("--writers-stopped"), backup: args.includes("--backup") ? value("--backup") : undefined }), null, 2))
}
