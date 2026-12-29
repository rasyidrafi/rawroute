import { afterEach, expect, test } from "bun:test"
import { closeLocalDatabase, ensureLocalDatabase, getDatabase } from "@rawroute/platform/server/database"
import { initializeAiPersistence } from "../local-db"
import { identity } from "./identity"
import { acceptHistory } from "./lineage"
import { activeLink } from "./types"

afterEach(closeLocalDatabase)

test("a higher counter cannot cover a missing or divergent revision; unchanged snapshots advance in place", async () => {
  process.env.SQLITE_PATH = ":memory:"
  process.env.STORAGE_BACKEND = "sqlite"
  initializeAiPersistence()
  await ensureLocalDatabase()
  const db = getDatabase()
  const local = identity(db)
  const day = { day: "2026-08-01", digest: "a".repeat(64), revision: 1, count: 5 }
  const at = "2026-08-02T00:00:00.000Z"
  db.run("INSERT INTO sync_links VALUES ('link','peer','peer-key','w','B','https://peer.example',?,'secret','active',1,?)", [at, at])
  const link = activeLink(db)!
  db.run("INSERT INTO sync_days(workspaceId,originNodeId,day,revision,count,digest) VALUES ('w',?,?,1,5,?)", [local.nodeId, day.day, day.digest])
  db.run("UPDATE sync_days SET revision=10,count=0,digest=?", ["b".repeat(64)])
  db.run("INSERT INTO sync_snapshots VALUES ('s','w','peer',?,1,5,?,'r',?,?)", [day.day, day.digest, at, at])
  db.run("INSERT INTO sync_days VALUES ('w','peer',?,1,5,?,'s',?)", [day.day, day.digest, at])
  const unchanged = [{ ...day, revision: 7 }]
  for (const prior of [{ ...day, revision: 2 }, { ...day, digest: "d".repeat(64) }]) {
    await expect(acceptHistory(link, { installed: [prior], unchanged })).rejects.toThrow("SYNC_CONFLICT")
    expect(db.query("SELECT revision FROM sync_days WHERE snapshot='s'").get()).toEqual({ revision: 1 })
  }
  await acceptHistory(link, { installed: [day], unchanged })
  expect(db.query("SELECT revision,count FROM sync_days WHERE snapshot='s'").get()).toEqual({ revision: 7, count: 5 })
})
