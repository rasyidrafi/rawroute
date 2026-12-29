import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { queryAudit } from "@rawroute/platform/server/audit"
import { closeLocalCache } from "@rawroute/platform/server/local-cache"
import { DEFAULT_WORKSPACE_ID } from "@rawroute/platform/contracts/workspace"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { closeLocalDatabase, getDatabase } from "@rawroute/platform/server/database"

import { ApiKeyConflictError, apiKeyValueHash, createApiKey, findApiKeyByValue, listApiKeys, rotateApiKey, _resetMemoryBackend } from "./store"
import { usageEventMeasures } from "./usage-projection"
import { seedAliases } from "./sync/aliases"
import { sealSecret } from "./sync/identity"
import type { Link } from "./sync/types"

const defaultWorkspace = { id: DEFAULT_WORKSPACE_ID, storageMode: "scoped" as const }
let temporaryDirectory: string | undefined

beforeEach(async () => {
  await closeLocalDatabase()
  await closeLocalCache()
  Object.assign(process.env, { NODE_ENV: "test", STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  globalThis.__rawrouteMemoryAudit = []
  _resetMemoryBackend()
})

afterEach(async () => {
  await closeLocalDatabase()
  await closeLocalCache()
  if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true })
  temporaryDirectory = undefined
})

test("random rotation preserves the key identity and immediately invalidates the previous value", async () => {
  await runInWorkspace(defaultWorkspace, async () => {
    const original = await createApiKey("Production client", "old-custom-token")
    expect(await findApiKeyByValue(original.key)).toMatchObject({ id: original.id, key: original.key })

    const rotated = await rotateApiKey(original.id)

    expect(rotated).toMatchObject({ id: original.id, name: original.name, createdAt: original.createdAt })
    expect(rotated.key).toMatch(/^sk-rr-[0-9a-f]{32}$/)
    expect(rotated.key).not.toBe(original.key)
    expect(await findApiKeyByValue(original.key)).toBeUndefined()
    expect(await findApiKeyByValue(rotated.key)).toMatchObject({ id: original.id, name: original.name, key: rotated.key })

    const audit = await queryAudit({ workspaceId: DEFAULT_WORKSPACE_ID })
    const rotationEvent = audit.find(event => event.resource === "gateway-key" && event.action === "credential.update")
    expect(rotationEvent).toMatchObject({ result: "success" })
    expect(JSON.stringify(rotationEvent)).not.toContain(original.key)
    expect(JSON.stringify(rotationEvent)).not.toContain(rotated.key)
  })
})

test("custom rotation uses creation validation and rejects current or globally-used values atomically", async () => {
  await runInWorkspace(defaultWorkspace, async () => {
    const original = await createApiKey("First key", "first-original")
    const occupied = await createApiKey("Second key", "second-occupied")
    await expect(rotateApiKey(original.id, original.key)).rejects.toBeInstanceOf(ApiKeyConflictError)

    const rotated = await rotateApiKey(original.id, "  custom-replacement  ")
    expect(rotated.key).toBe("custom-replacement")
    expect(rotated).toMatchObject({ id: original.id, name: original.name, createdAt: original.createdAt })
    await expect(rotateApiKey(original.id, rotated.key)).rejects.toBeInstanceOf(ApiKeyConflictError)
    await expect(rotateApiKey(original.id, occupied.key, "Rejected rename")).rejects.toBeInstanceOf(ApiKeyConflictError)
    expect((await listApiKeys()).find(key => key.id === original.id)?.name).toBe(original.name)
    await expect(rotateApiKey(original.id, " \n ")).rejects.toThrow("API key value is required.")
    await expect(rotateApiKey(original.id, "x".repeat(257))).rejects.toThrow("API key value must be 256 characters or fewer.")

    expect(await findApiKeyByValue(original.key)).toBeUndefined()
    expect(await findApiKeyByValue(rotated.key)).toMatchObject({ id: original.id })
    expect(await findApiKeyByValue(occupied.key)).toMatchObject({ id: occupied.id })
  })
})

test("rotation cannot target a key from another workspace", async () => {
  const original = await runInWorkspace({ id: "rotation-owner", storageMode: "scoped" }, () => createApiKey("Owner key", "owner-token"))

  await expect(runInWorkspace({ id: "rotation-other", storageMode: "scoped" }, () => rotateApiKey(original.id, "attacker-token")))
    .rejects.toThrow("API key not found.")

  await runInWorkspace({ id: "rotation-owner", storageMode: "scoped" }, async () => {
    expect(await findApiKeyByValue(original.key)).toMatchObject({ id: original.id })
    expect(await findApiKeyByValue("attacker-token")).toBeUndefined()
  })
})

test("SQLite rotation persists the replacement, index swap, workspace boundary, and secret-free audit", async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), "rawroute-api-key-rotation-"))
  Object.assign(process.env, { STORAGE_BACKEND: "sqlite", SQLITE_PATH: join(temporaryDirectory, "test.sqlite") })

  const original = await runInWorkspace({ id: "rotation-sqlite-owner", storageMode: "scoped" }, () => createApiKey("Persistent key", "sqlite-old-token"))
  const keyPath = `rawroute_workspaces/rotation-sqlite-owner/apiKeys/${original.id}`
  const createdDocument = getDatabase().query<{ data: string }, [string]>("SELECT data FROM rawroute_documents WHERE path = ?").get(keyPath)
  expect(JSON.parse(createdDocument!.data).keyChangedAt).toBe(original.createdAt)

  const db = getDatabase()
  const sharedSecret = "test-pair-map-secret"
  const link: Link = {
    linkId: "link-key-rotation-test",
    peerId: "peer-key-rotation-test",
    peerKey: "peer-public-key",
    workspaceId: "rotation-sqlite-owner",
    role: "A",
    origin: "https://peer.example",
    syncFrom: "2026-01-01T00:00:00.000Z",
    secret: sealSecret(sharedSecret),
    status: "active",
    generation: 1,
    createdAt: new Date().toISOString(),
  }
  db.query(`INSERT INTO sync_identity (singleton,nodeId,privateKey,publicKey) VALUES (1,'local-key-rotation-test','private','public')`)
    .run()
  db.query(`INSERT INTO sync_links (linkId,peerId,peerKey,workspaceId,role,origin,syncFrom,secret,status,generation,createdAt)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(link.linkId, link.peerId, link.peerKey, link.workspaceId, link.role, link.origin,
    link.syncFrom, link.secret, link.status, link.generation, link.createdAt)
  seedAliases(db, link)

  const remoteKey = "created-after-import"
  const remoteFingerprint = createHmac("sha256", sharedSecret).update(apiKeyValueHash(remoteKey), "utf8").digest("hex")
  const snapshotId = "snapshot-created-after-import"
  db.query(`INSERT INTO sync_snapshots (id,workspaceId,originNodeId,day,revision,count,digest,runId,cutoff,createdAt)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(snapshotId, link.workspaceId, link.peerId, "2026-06-10", 1, 1, "a".repeat(64),
    "run-created-after-import", "2026-06-11T00:00:00.000Z", "2026-06-11T00:00:00.000Z")
  db.query(`INSERT INTO sync_days (workspaceId,originNodeId,day,revision,count,digest,snapshot,cutoff)
    VALUES (?,?,?,?,?,?,?,?)`).run(link.workspaceId, link.peerId, "2026-06-10", 1, 1, "a".repeat(64), snapshotId, "2026-06-11T00:00:00.000Z")
  const measures = usageEventMeasures({ status: 200, costMicros: 20, pricingConfidence: "exact", gatewayModelId: "peer/model" })
  db.query(`INSERT INTO sync_peer_events (snapshot,originNodeId,eventId,fingerprint,completedAt,model,measures,localKeyId,mapping)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(snapshotId, link.peerId, "imported-before-key", remoteFingerprint, "2026-06-10T12:00:00.000Z",
    "peer/model", JSON.stringify(measures), null, "pending")

  const late = await runInWorkspace({ id: link.workspaceId, storageMode: "scoped" }, () => createApiKey("Late local key", remoteKey))
  expect(db.query<{ localKeyId: string | null; mapping: string }, [string]>(
    "SELECT localKeyId,mapping FROM sync_peer_events WHERE snapshot = ?",
  ).get(snapshotId)).toEqual({ localKeyId: late.id, mapping: "mapped" })

  await expect(runInWorkspace({ id: "rotation-sqlite-other", storageMode: "scoped" }, () => rotateApiKey(original.id, "sqlite-attacker-token")))
    .rejects.toThrow("API key not found.")

  const rotated = await runInWorkspace({ id: "rotation-sqlite-owner", storageMode: "scoped" }, () => rotateApiKey(original.id, "sqlite-new-token"))
  expect(rotated).toMatchObject({ id: original.id, name: original.name, createdAt: original.createdAt, key: "sqlite-new-token" })
  expect(rotated).not.toHaveProperty("keyChangedAt")
  const rotatedDocument = getDatabase().query<{ data: string }, [string]>("SELECT data FROM rawroute_documents WHERE path = ?").get(keyPath)
  expect(Date.parse(JSON.parse(rotatedDocument!.data).keyChangedAt)).toBeGreaterThan(Date.parse(original.createdAt))
  expect(await findApiKeyByValue(original.key)).toBeUndefined()
  expect(await findApiKeyByValue(rotated.key)).toMatchObject({ id: original.id })

  await closeLocalDatabase()
  const persisted = await runInWorkspace({ id: "rotation-sqlite-owner", storageMode: "scoped" }, async () => {
    const keys = await listApiKeys()
    return keys.find(apiKey => apiKey.id === original.id)
  })
  expect(persisted).toMatchObject({ id: original.id, name: original.name, createdAt: original.createdAt, key: "sqlite-new-token" })
  expect(persisted).not.toHaveProperty("keyChangedAt")

  const audit = await queryAudit({ workspaceId: "rotation-sqlite-owner" })
  const rotationEvent = audit.find(event => event.resource === "gateway-key" && event.action === "credential.update")
  expect(rotationEvent).toMatchObject({ result: "success" })
  expect(JSON.stringify(rotationEvent)).not.toContain(original.key)
  expect(JSON.stringify(rotationEvent)).not.toContain(rotated.key)
})
