import { Database } from "bun:sqlite"
import { chmodSync, existsSync, lstatSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { installSyncSchema, readSyncSchemaVersion, syncSchemaVersion, validateSyncSchema } from "@rawroute/gateway-ai/server/maintenance/sync-schema"

type Options = { apply?: boolean; writersStopped?: boolean; backup?: string }

/** Add the linked-server tables without changing any existing application data. */
export function migrateLinkedServers(file: string, options: Options = {}) {
  if (!file || !existsSync(file)) throw new Error("An explicit existing --sqlite path is required.")
  if (options.apply && !options.writersStopped) throw new Error("Stop all SQLite writers and pass --writers-stopped before --apply.")
  if (options.apply && (!options.backup || resolve(options.backup) === resolve(file))) throw new Error("Apply requires --backup with a new path separate from the SQLite source.")
  const info = lstatSync(file)
  if (info.isSymbolicLink() || !info.isFile()) throw new Error("The SQLite source must be a regular file.")

  const database = new Database(file, options.apply ? { readwrite: true } : { readonly: true })
  let transactionOpen = false
  try {
    const existingVersion = readSyncSchemaVersion(database)
    if (existingVersion !== undefined) {
      if (existingVersion !== syncSchemaVersion) throw new Error("Unsupported linked servers schema version.")
      validateSyncSchema(database)
      return { version: syncSchemaVersion, required: false, applied: false }
    }
    if (!database.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rawroute_documents'").get()) throw new Error("RawRoute document table is missing.")
    if (!options.apply) return { version: syncSchemaVersion, required: true, applied: false }

    const backup = resolve(options.backup!)
    if (existsSync(backup)) throw new Error("Refusing to overwrite an existing backup; choose a new --backup path.")

    database.run("PRAGMA busy_timeout = 0")
    database.run("PRAGMA locking_mode = EXCLUSIVE")
    database.run("BEGIN EXCLUSIVE")
    transactionOpen = true

    // Recheck after acquiring SQLite's exclusive lock so a concurrent conversion
    // cannot turn this apply into a stale plan.
    const lockedVersion = readSyncSchemaVersion(database)
    if (lockedVersion !== undefined) {
      if (lockedVersion !== syncSchemaVersion) throw new Error("Unsupported linked servers schema version.")
      validateSyncSchema(database)
      database.run("COMMIT")
      transactionOpen = false
      return { version: syncSchemaVersion, required: false, applied: false }
    }

    // Exclusive locking_mode keeps the stopped writer fenced across VACUUM.
    // Have SQLite stream the backup instead of allocating the full DB in Bun.
    database.run("COMMIT")
    transactionOpen = false
    writeFileSync(backup, "", { flag: "wx", mode: 0o600 })
    database.run("VACUUM INTO ?", [backup])
    chmodSync(backup, 0o600)
    const backupDatabase = new Database(backup, { readonly: true })
    try {
      if (backupDatabase.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check !== "ok") throw new Error("SQLite backup integrity check failed.")
    } finally { backupDatabase.close() }

    database.run("BEGIN EXCLUSIVE")
    transactionOpen = true
    installSyncSchema(database)
    validateSyncSchema(database)
    database.run("COMMIT")
    transactionOpen = false
    return { version: syncSchemaVersion, required: false, applied: true, backup }
  } catch (error) {
    if (transactionOpen && database.inTransaction) database.run("ROLLBACK")
    throw error
  } finally { database.close() }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const value = (flag: string) => {
    const index = args.indexOf(flag)
    return index < 0 ? undefined : args[index + 1]
  }
  const valueFlags = ["--sqlite", "--backup"]
  for (const flag of valueFlags) if (args.includes(flag) && (!value(flag) || value(flag)!.startsWith("--"))) throw new Error(`${flag} requires a path.`)
  const allowed = new Set([...valueFlags, "--apply", "--writers-stopped"])
  for (const arg of args) if (arg.startsWith("--") && !allowed.has(arg)) throw new Error(`Unknown option: ${arg}`)
  if (!value("--sqlite")) throw new Error("Usage: linked-servers.js --sqlite <file> [--apply --writers-stopped --backup <new-file>]")
  console.log(JSON.stringify(migrateLinkedServers(value("--sqlite")!, {
    apply: args.includes("--apply"),
    writersStopped: args.includes("--writers-stopped"),
    backup: value("--backup"),
  })))
}
