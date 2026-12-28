import { Database } from "bun:sqlite"
import { chmodSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import { collectionPrefix } from "@rawroute/platform/server/storage-config"

export function migrateUsageProtocolConverted(file: string, options: { apply?: boolean; writersStopped?: boolean; backup?: string } = {}) {
  if (!file || !existsSync(file)) throw new Error("An explicit existing --sqlite path is required")
  if (options.apply && !options.writersStopped) throw new Error("Stop all writers and pass --writers-stopped before --apply")
  const db = new Database(file, options.apply ? { readwrite: true } : { readonly: true })
  try {
    if (!db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rawroute_documents'").get()) throw new Error("RawRoute document table is missing")
    const root = `${collectionPrefix(db)}_workspaces/`
    const filter = "substr(collection_path,1,?)=? AND collection_path GLOB '*/usageEvents' AND json_type(data, '$.protocolConverted') IS NULL"
    const count = db.query<{ count: number }, [number, string]>(`SELECT count(*) AS count FROM rawroute_documents WHERE ${filter}`).get(root.length, root)!.count
    const history = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_projection_history'").get()
    if (history && db.query(`SELECT 1 FROM rawroute_documents WHERE ${filter} AND path IN (SELECT sourcePath FROM usage_projection_history WHERE reason IN ('invalid-raw-completion', 'noncanonical-raw-completion')) LIMIT 1`).get(root.length, root)) {
      throw new Error("Unresolved raw history requires offline operator review before backfill")
    }
    if (!options.apply || count === 0) return { applied: false, required: count > 0, count }
    db.run("PRAGMA busy_timeout = 0")
    db.run("PRAGMA locking_mode = EXCLUSIVE")
    db.run("BEGIN EXCLUSIVE")
    db.run("COMMIT")
    const backup = resolve(options.backup || `${file}.before-usage-protocol-converted`)
    if (backup === resolve(file) || existsSync(backup)) throw new Error("Refusing to overwrite source or backup")
    db.run("VACUUM INTO ?", [backup])
    chmodSync(backup, 0o600)
    const copy = new Database(backup, { readonly: true })
    try { if (copy.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check !== "ok") throw new Error("Backup integrity check failed") }
    finally { copy.close() }
    db.transaction(() => db.run(`UPDATE rawroute_documents SET data = json_set(data, '$.protocolConverted', json('false')) WHERE ${filter}`, [root.length, root])).exclusive()
    return { applied: true, required: false, count, backup }
  } finally { db.close() }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const value = (flag: string) => args[args.indexOf(flag) + 1]
  if (!args.includes("--sqlite")) throw new Error("Required: --sqlite <stopped database>; optional --apply --writers-stopped --backup <new file>")
  console.log(JSON.stringify(migrateUsageProtocolConverted(value("--sqlite")!, { apply: args.includes("--apply"), writersStopped: args.includes("--writers-stopped"), backup: args.includes("--backup") ? value("--backup") : undefined })))
}
