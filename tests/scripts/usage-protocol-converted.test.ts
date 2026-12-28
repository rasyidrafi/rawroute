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

test("uses the persisted custom namespace without SQL wildcard matches", () => {
  const dir = mkdtempSync(join(tmpdir(), "usage-protocol-prefix-"))
  const file = join(dir, "db.sqlite")
  try {
    const db = new Database(file)
    db.run("CREATE TABLE rawroute_documents(path TEXT, collection_path TEXT, data TEXT)")
    db.run("INSERT INTO rawroute_documents VALUES ('a', 'custom_workspaces/a/usageEvents', '{}'), ('b', 'customXworkspaces/a/usageEvents', '{}')")
    db.close()
    expect(migrateUsageProtocolConverted(file, { apply: true, writersStopped: true }).count).toBe(1)
    const result = new Database(file, { readonly: true })
    expect(result.query<{ data: string }, []>("SELECT data FROM rawroute_documents ORDER BY path").all().map(row => JSON.parse(row.data))).toEqual([{ protocolConverted: false }, {}])
    result.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("refuses to modify unresolved projection history", () => {
  const dir = mkdtempSync(join(tmpdir(), "usage-protocol-history-"))
  const file = join(dir, "db.sqlite")
  try {
    const db = new Database(file)
    db.run("CREATE TABLE rawroute_documents(path TEXT, collection_path TEXT, data TEXT)")
    db.run("INSERT INTO rawroute_documents VALUES ('event', 'rawroute_workspaces/a/usageEvents', '{}')")
    db.run("CREATE TABLE usage_projection_history(sourcePath TEXT, reason TEXT)")
    db.run("INSERT INTO usage_projection_history VALUES ('event', 'invalid-raw-completion')")
    db.close()
    expect(() => migrateUsageProtocolConverted(file, { apply: true, writersStopped: true })).toThrow("Unresolved raw history")
    const check = new Database(file, { readonly: true })
    expect(check.query<{ data: string }, []>("SELECT data FROM rawroute_documents").get()!.data).toBe("{}")
    check.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
