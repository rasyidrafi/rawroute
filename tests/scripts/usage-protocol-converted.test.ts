import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { migrateUsageProtocolConverted } from "../../scripts/migrations/usage-protocol-converted"

test("offline usage protocol migration preserves existing semantics and backs up data", () => {
  const dir = mkdtempSync(join(tmpdir(), "usage-protocol-"))
  const file = join(dir, "db.sqlite")
  try {
    const db = new Database(file)
    db.run("CREATE TABLE rawroute_documents(collection_path TEXT, data TEXT)")
    db.run("INSERT INTO rawroute_documents VALUES (?, ?), (?, ?), (?, ?)", ["rawroute_workspaces/a/usageEvents", '{"costMicros":3}', "rawroute_workspaces/a/usageEvents", '{"protocolConverted":true}', "rawroute_workspaces/a/other", '{}'])
    expect(() => migrateUsageProtocolConverted(file, { apply: true })).toThrow("Stop all writers")
    expect(migrateUsageProtocolConverted(file)).toMatchObject({ required: true, count: 1 })
    db.run("BEGIN EXCLUSIVE")
    try { expect(() => migrateUsageProtocolConverted(file, { apply: true, writersStopped: true })).toThrow() }
    finally { db.run("ROLLBACK"); db.close() }
    const backup = join(dir, "backup.sqlite")
    expect(migrateUsageProtocolConverted(file, { apply: true, writersStopped: true, backup })).toMatchObject({ applied: true, count: 1 })
    const migrated = new Database(file, { readonly: true })
    const original = new Database(backup, { readonly: true })
    try {
      expect(migrated.query<{ data: string }, []>("SELECT data FROM rawroute_documents ORDER BY rowid").all().map(row => JSON.parse(row.data))).toEqual([{ costMicros: 3, protocolConverted: false }, { protocolConverted: true }, {}])
      expect(JSON.parse(original.query<{ data: string }, []>("SELECT data FROM rawroute_documents ORDER BY rowid").get()!.data)).toEqual({ costMicros: 3 })
    } finally { migrated.close(); original.close() }
    expect(migrateUsageProtocolConverted(file, { apply: true, writersStopped: true })).toMatchObject({ required: false, count: 0 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
