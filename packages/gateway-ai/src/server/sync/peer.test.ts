import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import { Database } from "bun:sqlite"
import { generateKeyPairSync } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { initializeAiPersistence } from "../local-db"
import { closeLocalDatabase, getDatabase, withTransaction } from "@rawroute/platform/server/database"
import { consumeNonce, signRequest, signResponse, verifyRequest, verifyResponse } from "./crypto"
import { identity } from "./identity"
import type { Link, Manifest, Page, Run } from "./types"

let directory: string
let previousSqlitePath: string | undefined
let sourceManifestHandler: (link: Link, run: Run, cursor: number) => Promise<Manifest> = async (_link, run) => ({ ...run, source: [], active: [], next: null })
let postPeerHandler: (request: Request) => Promise<Response> = async () => {
  throw new Error("SYNC_PEER_UNAVAILABLE")
}
const acceptedHistory: Array<{ linkId: string; value: unknown }> = []

mock.module("./transport", () => ({
  postPeer: (request: Request) => postPeerHandler(request),
  validateOrigin: (origin: string) => origin,
}))
mock.module("./source", () => ({
  manifest: (link: Link, run: Run, cursor: number) => sourceManifestHandler(link, run, cursor),
  pullPage: async (): Promise<Page> => { throw new Error("SYNC_INVALID") },
}))
mock.module("./lineage", () => ({
  acceptHistory: async (link: Link, value: unknown) => { acceptedHistory.push({ linkId: link.linkId, value }) },
}))

const { callPeer, servePeer } = await import("./peer")

function keyPair(nodeId: string) {
  const keys = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "der" },
    publicKeyEncoding: { type: "spki", format: "der" },
  })
  return {
    nodeId,
    privateKey: keys.privateKey.toString("base64"),
    publicKey: keys.publicKey.toString("base64"),
  }
}

function linkFor(role: "A" | "B", peer = keyPair("node-peer")): Link {
  return {
    linkId: "link-peer-test",
    peerId: peer.nodeId,
    peerKey: peer.publicKey,
    workspaceId: "workspace-peer-test",
    role,
    origin: "https://peer.example",
    syncFrom: "2026-01-01T00:00:00.000Z",
    secret: "sealed-test-secret",
    status: "active",
    generation: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
  }
}

function insertLink(link: Link) {
  getDatabase().query(`INSERT INTO sync_links
    (linkId, peerId, peerKey, workspaceId, role, origin, syncFrom, secret, status, generation, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    link.linkId, link.peerId, link.peerKey, link.workspaceId, link.role, link.origin,
    link.syncFrom, link.secret, link.status, link.generation, link.createdAt,
  )
}

function signedRequest(url: string, linkId: string, bodyValue: Record<string, unknown>, signer: string, signedLinkId = linkId) {
  const body = JSON.stringify(bodyValue)
  const headers = signRequest(url, signedLinkId, body, signer)
  headers.set("content-type", "application/json")
  return { request: new Request(url, { method: "POST", headers, body }), body }
}

async function serveSigned(body: Record<string, unknown>, signer: string, signedLinkId = "link-peer-test") {
  const url = "https://rawroute.example/api/link/manifest"
  const signed = signedRequest(url, "link-peer-test", body, signer, signedLinkId)
  const response = await servePeer(signed.request, "manifest")
  const responseText = await response.text()
  const local = identity(getDatabase())
  const auth = verifyResponse(signed.request, new Response(responseText, { status: response.status, headers: response.headers }), responseText, local.publicKey, signedLinkId)
  return { response, value: JSON.parse(responseText) as Record<string, unknown>, auth }
}

beforeEach(async () => {
  previousSqlitePath = process.env.SQLITE_PATH
  directory = mkdtempSync(join(tmpdir(), "rawroute-peer-"))
  process.env.SQLITE_PATH = join(directory, "rawroute.sqlite")
  initializeAiPersistence()
  await withTransaction(async () => undefined)
  postPeerHandler = async () => { throw new Error("SYNC_PEER_UNAVAILABLE") }
  acceptedHistory.length = 0
  sourceManifestHandler = async (_link, run, cursor) => {
    if (cursor > 0) throw new Error("SYNC_CURSOR")
    return { ...run, source: [], active: [], next: null }
  }
})

afterEach(async () => {
  await closeLocalDatabase()
  if (previousSqlitePath === undefined) delete process.env.SQLITE_PATH
  else process.env.SQLITE_PATH = previousSqlitePath
  rmSync(directory, { recursive: true, force: true })
})

test("A records incoming runs and advances pending/success/failed direction states", async () => {
  const peer = keyPair("node-b")
  const link = linkFor("A", peer)
  const local = identity(getDatabase())
  insertLink(link)
  const base = { protocolVersion: 1, linkId: link.linkId, cutoff: "2026-02-03T00:00:00.000Z", cursor: 0 }

  const pending = await serveSigned({ ...base, runId: "run-pending", phase: "push" }, peer.privateKey)
  expect(pending.response.status).toBe(200)
  expect(getDatabase().query<{ pushStatus: string; pullStatus: string }, [string]>(
    "SELECT pushStatus, pullStatus FROM sync_runs WHERE runId = ?",
  ).get("run-pending")).toEqual({ pushStatus: "pending", pullStatus: "pending" })
  await serveSigned({ ...base, runId: "run-pending", phase: "pull" }, peer.privateKey)
  await serveSigned({ ...base, runId: "run-pending", phase: "done" }, peer.privateKey)

  const nextRun = { ...base, runId: "run-success", cutoff: "2026-02-04T00:00:00.000Z" }
  await serveSigned({ ...nextRun, phase: "push" }, peer.privateKey)
  await serveSigned({ ...nextRun, phase: "pull" }, peer.privateKey)
  await serveSigned({ ...nextRun, phase: "done" }, peer.privateKey)
  expect(getDatabase().query<{ pushStatus: string; pullStatus: string; finishedAt: string | null }, [string]>(
    "SELECT pushStatus, pullStatus, finishedAt FROM sync_runs WHERE runId = ?",
  ).get("run-success")).toEqual({ pushStatus: "success", pullStatus: "success", finishedAt: expect.any(String) })

  const failed = await serveSigned({ ...base, runId: "run-failed", cutoff: "2026-02-05T00:00:00.000Z", cursor: 1, phase: "push" }, peer.privateKey)
  expect(failed.value.error).toBe("SYNC_INVALID")
  expect(getDatabase().query<{ pushStatus: string; pullStatus: string; error: string }, [string]>(
    "SELECT pushStatus, pullStatus, error FROM sync_runs WHERE runId = ?",
  ).get("run-failed")).toEqual({ pushStatus: "failed", pullStatus: "pending", error: "SYNC_INVALID" })
  expect(getDatabase().query<{ count: number }, [string]>("SELECT count(*) AS count FROM sync_nonces WHERE linkId = ?").get(link.linkId)?.count).toBe(7)
  expect(local.nodeId).not.toBe(peer.nodeId)
})

test("A returns signed revision retry and restore conflict errors without exposing internals", async () => {
  const peer = keyPair("node-b")
  const link = linkFor("A", peer)
  insertLink(link)
  const base = { protocolVersion: 1, linkId: link.linkId, runId: "run-retry", cutoff: "2026-02-03T00:00:00.000Z", cursor: 0, phase: "push" }

  sourceManifestHandler = async () => { throw new Error("SYNC_REVISION") }
  const revision = await serveSigned(base, peer.privateKey)
  expect(revision.response.status).toBe(409)
  expect(revision.value).toEqual({ error: "SYNC_REVISION" })
  expect(getDatabase().query<{ pushStatus: string; error: string }, [string]>(
    "SELECT pushStatus, error FROM sync_runs WHERE runId = ?",
  ).get(base.runId)).toEqual({ pushStatus: "failed", error: "SYNC_REVISION" })

  sourceManifestHandler = async (_link, run) => ({ ...run, source: [], active: [], next: null })
  await serveSigned(base, peer.privateKey)
  expect(getDatabase().query<{ pushStatus: string; attempt: number; error: string | null }, [string]>(
    "SELECT pushStatus, attempt, error FROM sync_runs WHERE runId = ?",
  ).get(base.runId)).toEqual({ pushStatus: "pending", attempt: 1, error: null })
  await serveSigned({ ...base, phase: "pull" }, peer.privateKey)
  await serveSigned({ ...base, phase: "done" }, peer.privateKey)

  sourceManifestHandler = async () => { throw new Error("SYNC_CONFLICT") }
  const conflict = await serveSigned({ ...base, runId: "run-restore-conflict", cutoff: "2026-02-04T00:00:00.000Z" }, peer.privateKey)
  expect(conflict.response.status).toBe(409)
  expect(conflict.value).toEqual({ error: "SYNC_CONFLICT" })
})

test("A supersedes an unfinished run only with a later cutoff and rejects stale phase traffic", async () => {
  const peer = keyPair("node-b")
  const link = linkFor("A", peer)
  insertLink(link)
  const base = { protocolVersion: 1, linkId: link.linkId, cursor: 0, phase: "push" }

  await serveSigned({ ...base, runId: "run-old", cutoff: "2026-02-03T00:00:00.000Z" }, peer.privateKey)
  const tooEarly = await serveSigned({ ...base, runId: "run-not-later", cutoff: "2026-02-03T00:00:00.000Z" }, peer.privateKey)
  expect(tooEarly.value.error).toBe("SYNC_CONFLICT")
  expect(getDatabase().query("SELECT runId FROM sync_runs ORDER BY runId").all()).toEqual([{ runId: "run-old" }])

  await serveSigned({ ...base, runId: "run-new", cutoff: "2026-02-04T00:00:00.000Z" }, peer.privateKey)
  expect(getDatabase().query<{ pushStatus: string; error: string; finishedAt: string | null }, [string]>(
    "SELECT pushStatus, error, finishedAt FROM sync_runs WHERE runId = ?",
  ).get("run-old")).toEqual({ pushStatus: "failed", error: "SYNC_CONFLICT", finishedAt: expect.any(String) })
  const stale = await serveSigned({ ...base, runId: "run-old", cutoff: "2026-02-03T00:00:00.000Z" }, peer.privateKey)
  expect(stale.value.error).toBe("SYNC_CONFLICT")
})

test("A keeps run phases monotonic, completes only after the final manifest page, and accepts history on push/pull", async () => {
  const peer = keyPair("node-b")
  const link = linkFor("A", peer)
  insertLink(link)
  const base = { protocolVersion: 1, linkId: link.linkId, runId: "run-monotonic", cutoff: "2026-02-03T00:00:00.000Z" }

  const earlyPull = await serveSigned({ ...base, cursor: 0, phase: "pull" }, peer.privateKey)
  expect(earlyPull.value.error).toBe("SYNC_CONFLICT")
  expect(getDatabase().query("SELECT runId FROM sync_runs").all()).toEqual([])

  sourceManifestHandler = async (_link, run, cursor) => ({ ...run, source: [], active: [], next: cursor === 0 ? 1 : null })
  const historyValue = { boundary: "2026-01-01T00:00:00.000Z", evidence: "matching" }
  await serveSigned({ ...base, cursor: 0, phase: "push", history: historyValue }, peer.privateKey)
  expect(acceptedHistory).toEqual([{ linkId: link.linkId, value: historyValue }])
  await serveSigned({ ...base, cursor: 0, phase: "pull", history: historyValue }, peer.privateKey)
  expect(acceptedHistory).toHaveLength(2)

  const repeatedPush = await serveSigned({ ...base, cursor: 0, phase: "push" }, peer.privateKey)
  expect(repeatedPush.response.status).toBe(200)
  const unfinished = getDatabase().query<{ pushStatus: string; pullStatus: string; finishedAt: string | null }, [string]>(
    "SELECT pushStatus, pullStatus, finishedAt FROM sync_runs WHERE runId = ?",
  ).get(base.runId)
  expect(unfinished).toEqual({ pushStatus: "success", pullStatus: "pending", finishedAt: null })

  await serveSigned({ ...base, cursor: 0, phase: "done" }, peer.privateKey)
  expect(getDatabase().query<{ finishedAt: string | null }, [string]>("SELECT finishedAt FROM sync_runs WHERE runId = ?").get(base.runId)?.finishedAt).toBeNull()
  await serveSigned({ ...base, cursor: 1, phase: "done" }, peer.privateKey)
  const finishedAt = getDatabase().query<{ finishedAt: string | null }, [string]>("SELECT finishedAt FROM sync_runs WHERE runId = ?").get(base.runId)?.finishedAt
  expect(finishedAt).toEqual(expect.any(String))

  const repeatedManifest = await serveSigned({ ...base, cursor: 0, phase: "push" }, peer.privateKey)
  expect(repeatedManifest.value.error).toBe("SYNC_COMPLETED")
  await serveSigned({ ...base, cursor: 1, phase: "done" }, peer.privateKey)
  expect(getDatabase().query<{ finishedAt: string | null }, [string]>("SELECT finishedAt FROM sync_runs WHERE runId = ?").get(base.runId)?.finishedAt).toBe(finishedAt)

  const invalidHistoryPhase = await serveSigned({ ...base, cursor: 0, phase: "done", history: historyValue }, peer.privateKey)
  expect(invalidHistoryPhase.value.error).toBe("SYNC_INVALID")
  expect(acceptedHistory).toHaveLength(2)
})

test("A signs version, identity and revocation errors and persists only authenticated request nonces", async () => {
  const peer = keyPair("node-b")
  const wrongPeer = keyPair("wrong-node")
  const link = linkFor("A", peer)
  insertLink(link)
  const base = { linkId: link.linkId, runId: "run-terminal", cutoff: "2026-02-03T00:00:00.000Z", cursor: 0, phase: "push" }

  const version = await serveSigned({ ...base, protocolVersion: 2 }, peer.privateKey)
  expect(version.response.status).toBe(426)
  expect(version.value.error).toBe("SYNC_VERSION")

  const identityError = await serveSigned({ ...base, protocolVersion: 1 }, wrongPeer.privateKey)
  expect(identityError.response.status).toBe(401)
  expect(identityError.value.error).toBe("SYNC_IDENTITY")

  const bodyBound = await serveSigned({ ...base, protocolVersion: 1 }, peer.privateKey, "signed-for-another-link")
  expect(bodyBound.response.status).toBe(401)
  expect(bodyBound.value.error).toBe("SYNC_IDENTITY")

  getDatabase().query("UPDATE sync_links SET status = 'revoked' WHERE linkId = ?").run(link.linkId)
  const revoked = await serveSigned({ ...base, protocolVersion: 1 }, peer.privateKey)
  expect(revoked.response.status).toBe(410)
  expect(revoked.value.error).toBe("SYNC_REVOKED")
  expect(getDatabase().query<{ count: number }, [string]>("SELECT count(*) AS count FROM sync_nonces WHERE linkId = ?").get(link.linkId)?.count).toBe(2)
})

test("callPeer revoke remains signed and persists its response nonce after B has revoked locally", async () => {
  const remote = keyPair("node-a")
  const link = { ...linkFor("B", remote), status: "revoked" as const }
  const local = identity(getDatabase())
  insertLink(link)
  const remoteDatabase = new Database(":memory:")
  remoteDatabase.run("CREATE TABLE sync_nonces (linkId TEXT NOT NULL, nonce TEXT NOT NULL, expiresAt TEXT NOT NULL, PRIMARY KEY (linkId, nonce))")

  postPeerHandler = async request => {
    const requestBody = await request.clone().text()
    const requestNonce = verifyRequest(request, requestBody, local.publicKey, link.linkId)
    consumeNonce(remoteDatabase, link.linkId, requestNonce.nonce, requestNonce.expiresAt)
    const responseBody = JSON.stringify({ ok: true })
    const headers = signResponse(request, 200, responseBody, remote.privateKey)
    headers.set("content-type", "application/json")
    return new Response(responseBody, { status: 200, headers })
  }

  try {
    await expect(callPeer(link, "revoke", undefined)).resolves.toEqual({ ok: true })
    expect(remoteDatabase.query<{ count: number }, []>("SELECT count(*) AS count FROM sync_nonces").get()?.count).toBe(1)
    expect(getDatabase().query<{ count: number }, [string]>("SELECT count(*) AS count FROM sync_nonces WHERE linkId = ?").get(link.linkId)?.count).toBe(1)

    postPeerHandler = async request => {
      const requestBody = await request.clone().text()
      const requestNonce = verifyRequest(request, requestBody, local.publicKey, link.linkId)
      consumeNonce(remoteDatabase, link.linkId, requestNonce.nonce, requestNonce.expiresAt)
      const responseBody = JSON.stringify({ error: "SYNC_REVOKED" })
      const headers = signResponse(request, 410, responseBody, remote.privateKey)
      headers.set("content-type", "application/json")
      return new Response(responseBody, { status: 410, headers })
    }
    await expect(callPeer(link, "revoke", undefined)).resolves.toEqual({ ok: true })
    expect(remoteDatabase.query<{ count: number }, []>("SELECT count(*) AS count FROM sync_nonces").get()?.count).toBe(2)
    expect(getDatabase().query<{ count: number }, [string]>("SELECT count(*) AS count FROM sync_nonces WHERE linkId = ?").get(link.linkId)?.count).toBe(2)

    postPeerHandler = async () => new Response("temporary Caddy error", { status: 503 })
    await expect(callPeer(link, "revoke", undefined)).rejects.toThrow("SYNC_UNAVAILABLE")
    expect(getDatabase().query<{ count: number }, [string]>("SELECT count(*) AS count FROM sync_nonces WHERE linkId = ?").get(link.linkId)?.count).toBe(2)
  } finally {
    remoteDatabase.close()
  }
})
