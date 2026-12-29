import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeLocalDatabase, getDatabase, withTransaction } from "@rawroute/platform/server/database"
import { closeLocalCache } from "@rawroute/platform/server/local-cache"
import { configurePlatformServer } from "@rawroute/platform/server/runtime"
import { DEFAULT_WORKSPACE_ID } from "@rawroute/platform/contracts/workspace"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { initializeAiPersistence } from "../local-db"
import { acceptRevoke, createInvite, joinServer, publicOrigin, redeemPair, unlinkServer } from "./pairing"
import { signRequest, signResponse, verifyResponse } from "./crypto"
import { fingerprint, identity } from "./identity"
import * as transport from "./transport"
import type { Link } from "./types"

const workspace = { id: DEFAULT_WORKSPACE_ID, storageMode: "scoped" as const }
let temporaryDirectory: string | undefined
let previousEnv: Record<string, string | undefined> = {}

function makePeerIdentity() {
  const pair = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "der", type: "pkcs8" },
    publicKeyEncoding: { format: "der", type: "spki" },
  })
  return {
    nodeId: randomUUID(),
    privateKey: pair.privateKey.toString("base64"),
    publicKey: pair.publicKey.toString("base64"),
  }
}

function invitationValue(url: string) {
  return JSON.parse(Buffer.from(new URL(url).hash.slice(1), "base64url").toString("utf8")) as {
    token: string
    nodeId: string
    fingerprint: string
    candidateStart: string
  }
}

function eventFilter(eventIds: string[]) {
  const bitsPerEvent = 48
  const hashes = 33
  if (eventIds.length === 0) return { eventCount: 0, eventFilter: "", eventFilterBits: 0, eventFilterHashes: 0 }
  const bitCount = Math.ceil(eventIds.length * bitsPerEvent / 8) * 8
  const bytes = Buffer.alloc(bitCount / 8)
  for (const id of eventIds) {
    const hash = createHash("sha256").update(id, "utf8").digest()
    const first = hash.readUInt32BE(0)
    const step = (hash.readUInt32BE(4) | 1) >>> 0
    for (let index = 0; index < hashes; index += 1) {
      const bit = (first + index * step) % bitCount
      bytes[Math.floor(bit / 8)]! |= 1 << (bit % 8)
    }
  }
  return { eventCount: eventIds.length, eventFilter: bytes.toString("base64url"), eventFilterBits: bitCount, eventFilterHashes: hashes }
}

function pairContinuity(secret: string, nodeA: string, nodeB: string) {
  const nodes = [nodeA, nodeB].sort()
  return createHmac("sha256", secret).update("rawroute-sync-continuity-v1\0", "utf8")
    .update(nodes[0]!, "utf8").update("\0", "utf8")
    .update(nodes[1]!, "utf8").digest("hex")
}

async function signedRedeem(invitationUrl: string, peer: ReturnType<typeof makePeerIdentity>, options: {
  token?: string
  linkId?: string
  budgetStart?: string
  eventIds?: string[]
  scopeProof?: string
  continuityTag?: string | null
} = {}) {
  const invitation = invitationValue(invitationUrl)
  const linkId = options.linkId || randomBytes(32).toString("hex")
  const requestUrl = `${new URL(invitationUrl).origin}/api/link/pair`
  const body = JSON.stringify({
    protocolVersion: 1,
    scope: "usage:sync",
    token: options.token || invitation.token,
    linkId,
    inviterNodeId: invitation.nodeId,
    inviterFingerprint: invitation.fingerprint,
    nodeId: peer.nodeId,
    publicKey: peer.publicKey,
    fingerprint: fingerprint(peer.publicKey),
    history: {
      budgetStart: options.budgetStart || "2025-01-01T00:00:00.000Z",
      coverageFrom: (options.budgetStart || "2025-01-01T00:00:00.000Z") < invitation.candidateStart
        ? options.budgetStart || "2025-01-01T00:00:00.000Z" : invitation.candidateStart,
      complete: true,
      ...eventFilter(options.eventIds ?? []),
    },
    continuityTag: options.continuityTag ?? null,
    scopeProof: options.scopeProof ?? "c".repeat(64),
  })
  const request = new Request(requestUrl, {
    method: "POST",
    headers: signRequest(requestUrl, linkId, body, peer.privateKey),
    body,
  })
  const response = await redeemPair(request, body)
  const responseBody = await response.text()
  const value = JSON.parse(responseBody) as Record<string, unknown>
  if (typeof value.publicKey === "string" && value.publicKey) verifyResponse(request, response, responseBody, value.publicKey, linkId)
  return { request, response, value }
}

async function invite() {
  return runInWorkspace(workspace, () => createInvite(workspace.id))
}

beforeEach(async () => {
  await closeLocalDatabase()
  await closeLocalCache()
  previousEnv = {
    NODE_ENV: process.env.NODE_ENV,
    STORAGE_BACKEND: process.env.STORAGE_BACKEND,
    SQLITE_PATH: process.env.SQLITE_PATH,
    RAWROUTE_PUBLIC_ORIGIN: process.env.RAWROUTE_PUBLIC_ORIGIN,
    RAWROUTE_PUBLIC_URL: process.env.RAWROUTE_PUBLIC_URL,
  }
  temporaryDirectory = await mkdtemp(join(tmpdir(), "rawroute-sync-pairing-"))
  Object.assign(process.env, {
    NODE_ENV: "test",
    STORAGE_BACKEND: "sqlite",
    SQLITE_PATH: join(temporaryDirectory, "pairing.sqlite"),
    RAWROUTE_PUBLIC_ORIGIN: undefined,
    RAWROUTE_PUBLIC_URL: "https://pair.example.test/",
  })
  delete process.env.RAWROUTE_PUBLIC_ORIGIN
  configurePlatformServer({ identity: { initialize: () => {}, changed: () => {} }, participants: [] })
  initializeAiPersistence()
  await withTransaction(async () => { getDatabase().query("SELECT 1").get() })
})

afterEach(async () => {
  jest.restoreAllMocks()
  await closeLocalDatabase()
  await closeLocalCache()
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true })
  temporaryDirectory = undefined
})

test("creates a fragment-only, ten-minute invite using the configured public origin", async () => {
  const start = Date.now()
  const value = await invite()
  const parsed = new URL(value.url)
  const invitation = invitationValue(value.url)

  expect(publicOrigin()).toBe("https://pair.example.test")
  expect(parsed.origin).toBe("https://pair.example.test")
  expect(parsed.pathname).toBe("/pair")
  expect(parsed.search).toBe("")
  expect(invitation.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(invitation.fingerprint).toMatch(/^[a-f0-9]{64}$/)
  expect(Date.parse(invitation.candidateStart)).not.toBeNaN()
  expect(Date.parse(value.expiresAt)).toBeGreaterThanOrEqual(start + 9 * 60_000)
  expect(Date.parse(value.expiresAt)).toBeLessThanOrEqual(Date.now() + 10 * 60_000)
  expect(await runInWorkspace(workspace, async () => getDatabase().query("SELECT result FROM sync_invites").get())).toEqual({ result: null })
})

test("redeems once, returns the same secret on a signed retry, and selects the earlier proven budget boundary", async () => {
  const value = await invite()
  const peer = makePeerIdentity()
  const localStart = "2025-02-01T00:00:00.000Z"
  await runInWorkspace(workspace, () => withTransaction(async () => {
    const path = `rawroute_workspaces/${workspace.id}/budgetWindows/current`
    getDatabase().query("INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)").run(
      path,
      `rawroute_workspaces/${workspace.id}/budgetWindows`,
      "current",
      JSON.stringify({ start: localStart, end: "2025-02-08T00:00:00.000Z", bypassLimits: false }),
    )
  }))

  const first = await signedRedeem(value.url, peer, { budgetStart: "2025-01-10T00:00:00.000Z" })
  expect(first.response.status).toBe(200)
  expect(first.value.syncFrom).toBe("2025-01-10T00:00:00.000Z")
  expect(first.value.secret).toEqual(expect.any(String))
  const retry = await signedRedeem(value.url, peer, {
    budgetStart: "2025-01-10T00:00:00.000Z",
    linkId: String(first.value.linkId),
  })
  expect(retry.response.status).toBe(200)
  expect(retry.value.secret).toBe(first.value.secret)
  expect(retry.value.syncFrom).toBe(first.value.syncFrom)
  expect(await runInWorkspace(workspace, async () => getDatabase().query("SELECT COUNT(*) AS count FROM sync_links").get())).toEqual({ count: 1 })
})

test("falls back to pairing time when the event ID preflight finds a cross-source collision", async () => {
  const value = await invite()
  const peer = makePeerIdentity()
  const at = new Date(Date.now() - 1_000).toISOString()
  await runInWorkspace(workspace, () => withTransaction(async () => {
    const collection = `rawroute_workspaces/${workspace.id}/usageEvents`
    getDatabase().query("INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)").run(
      `${collection}/shared-event`, collection, "shared-event", JSON.stringify({ completedAt: at }),
    )
  }))
  const before = Date.now()
  const result = await signedRedeem(value.url, peer, { budgetStart: "2025-01-01T00:00:00.000Z", eventIds: ["shared-event"] })

  expect(result.response.status).toBe(200)
  expect(Date.parse(String(result.value.syncFrom))).toBeGreaterThanOrEqual(before)
})

test("keeps the pairing-time boundary when A's active budget starts before B can prove coverage", async () => {
  const value = await invite()
  const peer = makePeerIdentity()
  const localStart = "2025-01-01T00:00:00.000Z"
  await runInWorkspace(workspace, () => withTransaction(async () => {
    const path = `rawroute_workspaces/${workspace.id}/budgetWindows/current`
    getDatabase().query("INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)").run(
      path,
      `rawroute_workspaces/${workspace.id}/budgetWindows`,
      "current",
      JSON.stringify({ start: localStart, end: "2025-01-08T00:00:00.000Z", bypassLimits: false }),
    )
  }))
  const before = Date.now()
  const result = await signedRedeem(value.url, peer, { budgetStart: "2025-02-01T00:00:00.000Z" })

  expect(result.response.status).toBe(200)
  expect(Date.parse(String(result.value.syncFrom))).toBeGreaterThanOrEqual(before)
})

test("uses exact event-ID evidence beyond the former 512-event preflight threshold", async () => {
  const value = await invite()
  const peer = makePeerIdentity()
  const eventIds = Array.from({ length: 600 }, (_, index) => `peer-event-${String(index).padStart(4, "0")}-${"x".repeat(24)}`)
  const result = await signedRedeem(value.url, peer, { budgetStart: "2025-01-01T00:00:00.000Z", eventIds })

  expect(result.response.status).toBe(200)
  expect(result.value.syncFrom).toBe("2025-01-01T00:00:00.000Z")
})

test("keeps the earlier boundary for large independent complete histories", async () => {
  const value = await invite()
  const peer = makePeerIdentity()
  const completedAt = "2025-03-01T12:00:00.000Z"
  const localIds = Array.from({ length: 25_000 }, (_, index) => `local-event-${String(index).padStart(5, "0")}`)
  const peerIds = Array.from({ length: 25_000 }, (_, index) => `peer-event-${String(index).padStart(5, "0")}`)
  await runInWorkspace(workspace, () => withTransaction(async () => {
    const collection = `rawroute_workspaces/${workspace.id}/usageEvents`
    const insert = getDatabase().query("INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)")
    for (const id of localIds) {
      insert.run(`${collection}/${id}`, collection, id, JSON.stringify({ completedAt }))
    }
  }))

  const result = await signedRedeem(value.url, peer, {
    budgetStart: "2025-01-01T00:00:00.000Z",
    eventIds: peerIds,
  })

  expect(result.response.status).toBe(200)
  expect(result.value.syncFrom).toBe("2025-01-01T00:00:00.000Z")
})

test("rejects an invalid join URL before opening a peer connection", async () => {
  const fetch = jest.spyOn(globalThis, "fetch")
  await expect(runInWorkspace(workspace, () => joinServer(workspace.id, "http://pair.example.test/pair#bad"))).rejects.toThrow("SYNC_INVITE_INVALID")
  expect(fetch).not.toHaveBeenCalled()
})

test("retries a lost pairing response with the same pending link identity", async () => {
  const local = await runInWorkspace(workspace, () => withTransaction(async () => identity(getDatabase())))
  const remote = makePeerIdentity()
  const token = randomBytes(32).toString("base64url")
  const fragment = Buffer.from(JSON.stringify({ token, nodeId: remote.nodeId, fingerprint: fingerprint(remote.publicKey), candidateStart: "2025-01-01T00:00:00.000Z" }), "utf8").toString("base64url")
  const url = `https://pair.example.test/pair#${fragment}`
  const expectedLinkId = createHmac("sha256", Buffer.from(local.privateKey, "base64"))
    .update("rawroute-sync-link-v1\0", "utf8").update(token, "utf8").update("\0", "utf8")
    .update(local.nodeId, "utf8").update("\0", "utf8").update(workspace.id, "utf8").digest("hex")
  let firstLinkId: string | undefined
  let attempts = 0
  jest.spyOn(transport, "postPeer").mockImplementation(async request => {
    const body = JSON.parse(await request.clone().text()) as { linkId: string; history: { coverageFrom: string } }
    expect(body.linkId).toBe(expectedLinkId)
    expect(body.history.coverageFrom).toBe("2025-01-01T00:00:00.000Z")
    attempts += 1
    if (attempts === 1) {
      firstLinkId = body.linkId
      throw new Error("SYNC_TEST_RESPONSE_LOST")
    }
    expect(body.linkId).toBe(firstLinkId!)
    const responseBody = JSON.stringify({
      protocolVersion: 1,
      scope: "usage:sync",
      linkId: body.linkId,
      nodeId: remote.nodeId,
      publicKey: remote.publicKey,
      fingerprint: fingerprint(remote.publicKey),
      peerId: local.nodeId,
      peerKey: local.publicKey,
      origin: "https://pair.example.test",
      syncFrom: "2025-01-01T00:00:00.000Z",
      generation: 1,
      secret: randomBytes(32).toString("base64url"),
      continuityTag: null,
    })
    return new Response(responseBody, {
      status: 200,
      headers: signResponse(request, 200, responseBody, remote.privateKey),
    })
  })

  await expect(runInWorkspace(workspace, () => joinServer(workspace.id, url))).rejects.toThrow("SYNC_TEST_RESPONSE_LOST")
  await runInWorkspace(workspace, () => joinServer(workspace.id, url))
  const linked = await runInWorkspace(workspace, () => withTransaction(async () => getDatabase().query<Link, []>(
    "SELECT * FROM sync_links WHERE status = 'active'",
  ).get()))
  expect(attempts).toBe(2)
  expect(linked?.role).toBe("B")
  expect(linked?.linkId).toBe(firstLinkId)

  await runInWorkspace(workspace, () => withTransaction(async () => {
    getDatabase().query("UPDATE sync_links SET status = 'revoked',generation = generation + 1 WHERE linkId = ?").run(firstLinkId!)
  }))
  const changedRemote = { ...makePeerIdentity(), nodeId: remote.nodeId }
  const changedFragment = Buffer.from(JSON.stringify({
    token: randomBytes(32).toString("base64url"), nodeId: changedRemote.nodeId,
    fingerprint: fingerprint(changedRemote.publicKey), candidateStart: "2025-01-01T00:00:00.000Z",
  }), "utf8").toString("base64url")
  await expect(runInWorkspace(workspace, () => joinServer(workspace.id, `https://pair.example.test/pair#${changedFragment}`)))
    .rejects.toThrow("SYNC_PEER_IDENTITY")
  const otherWorkspace = { id: `pairing-${randomUUID()}`, storageMode: "scoped" as const }
  await expect(runInWorkspace(otherWorkspace, () => joinServer(otherWorkspace.id, url))).rejects.toThrow("SYNC_PEER_SCOPE")
  expect(attempts).toBe(2)
})

test("rejects invite replay by another link identity and lets a verified revoke take effect locally", async () => {
  const value = await invite()
  const peer = makePeerIdentity()
  const first = await signedRedeem(value.url, peer)
  expect(first.response.status).toBe(200)

  const replay = await signedRedeem(value.url, peer, { linkId: randomBytes(32).toString("hex") })
  expect(replay.response.status).toBe(409)
  expect(replay.value.error).toBe("SYNC_INVITE_USED")

  const active = await runInWorkspace(workspace, () => withTransaction(async () => getDatabase().query<Link, []>("SELECT * FROM sync_links WHERE status = 'active'").get()!))
  await acceptRevoke(active)
  const revoked = await runInWorkspace(workspace, () => withTransaction(async () => getDatabase().query<{ status: string }, [string]>("SELECT status FROM sync_links WHERE linkId = ?").get(active.linkId)))
  expect(revoked?.status).toBe("revoked")
})

test("a new invitation recovers a lost initial response after A unlinks, only for the original B workspace", async () => {
  const peer = makePeerIdentity()
  const initial = await signedRedeem((await invite()).url, peer)
  expect(initial.response.status).toBe(200)
  await runInWorkspace(workspace, () => unlinkServer(workspace.id))
  const retry = await invite()
  const different = await signedRedeem(retry.url, peer, { scopeProof: "b".repeat(64) })
  expect(different.value.error).toBe("SYNC_PEER_SCOPE")
  const recovered = await signedRedeem(retry.url, peer)
  expect(recovered.response.status).toBe(200)
  expect(recovered.value.secret).toBe(initial.value.secret)
  expect(recovered.value.syncFrom).toBe(initial.value.syncFrom)
})

test("preserves the original syncFrom across same-peer relinking", async () => {
  const firstInvite = await invite()
  const peer = makePeerIdentity()
  const first = await signedRedeem(firstInvite.url, peer, { budgetStart: "2025-01-01T00:00:00.000Z" })
  const firstInvitation = invitationValue(firstInvite.url)
  const active = await runInWorkspace(workspace, () => withTransaction(async () => getDatabase().query<Link, []>("SELECT * FROM sync_links WHERE status = 'active'").get()!))
  await acceptRevoke(active)

  const secondInvite = await invite()
  const expectedContinuity = pairContinuity(String(first.value.secret), firstInvitation.nodeId, peer.nodeId)
  const wrongContinuity = await signedRedeem(secondInvite.url, peer, {
    budgetStart: "2026-12-01T00:00:00.000Z",
    continuityTag: "0".repeat(64),
  })
  expect(wrongContinuity.response.status).toBe(409)
  expect(wrongContinuity.value.error).toBe("SYNC_LINK_CONTINUITY")

  const second = await signedRedeem(secondInvite.url, peer, { budgetStart: "2026-12-01T00:00:00.000Z" })
  expect(second.response.status).toBe(409)
  expect(second.value.error).toBe("SYNC_LINK_CONTINUITY")

  const relinked = await signedRedeem(secondInvite.url, peer, {
    budgetStart: "2026-12-01T00:00:00.000Z",
    continuityTag: expectedContinuity,
  })
  expect(relinked.response.status).toBe(200)
  expect(relinked.value.syncFrom).toBe(first.value.syncFrom)
  const rows = await runInWorkspace(workspace, () => withTransaction(async () => getDatabase().query<{ linkId: string; status: string; syncFrom: string }, []>(
    "SELECT linkId,status,syncFrom FROM sync_links ORDER BY createdAt,linkId",
  ).all()))
  expect(rows).toHaveLength(2)
  expect(rows.map(row => row.status)).toEqual(["revoked", "active"])
  expect(rows.every(row => row.syncFrom === first.value.syncFrom)).toBe(true)
})

test("does not let the same peer inherit a pairing in another workspace", async () => {
  const firstInvite = await invite()
  const peer = makePeerIdentity()
  const first = await signedRedeem(firstInvite.url, peer)
  expect(first.response.status).toBe(200)
  const active = await runInWorkspace(workspace, () => withTransaction(async () => getDatabase().query<Link, []>("SELECT * FROM sync_links WHERE status = 'active'").get()!))
  await acceptRevoke(active)

  const otherWorkspace = { id: `pairing-${randomUUID()}`, storageMode: "scoped" as const }
  const secondInvite = await runInWorkspace(otherWorkspace, () => createInvite(otherWorkspace.id))
  const secondToken = invitationValue(secondInvite.url).token
  const result = await signedRedeem(secondInvite.url, peer)

  expect(result.response.status).toBe(409)
  expect(result.value.error).toBe("SYNC_PEER_SCOPE")
  expect(await runInWorkspace(otherWorkspace, () => withTransaction(async () => getDatabase().query<{ redeemer: string | null }, [string]>(
    "SELECT redeemer FROM sync_invites WHERE digest = ?",
  ).get(createHash("sha256").update(secondToken).digest("hex"))))).toEqual({ redeemer: null })
})

test("rejects a changed peer key and invalidates older open invitations", async () => {
  const staleInvite = await invite()
  const currentInvite = await invite()
  const peer = makePeerIdentity()
  const stale = await signedRedeem(staleInvite.url, peer)
  expect(stale.response.status).toBe(400)
  expect(stale.value.error).toBe("SYNC_INVITE_INVALID")

  const first = await signedRedeem(currentInvite.url, peer)
  expect(first.response.status).toBe(200)
  const active = await runInWorkspace(workspace, () => withTransaction(async () => getDatabase().query<Link, []>("SELECT * FROM sync_links WHERE status = 'active'").get()!))
  await acceptRevoke(active)

  const relinkInvite = await invite()
  const changedPeer = { ...makePeerIdentity(), nodeId: peer.nodeId }
  const changed = await signedRedeem(relinkInvite.url, changedPeer)
  expect(changed.response.status).toBe(409)
  expect(changed.value.error).toBe("SYNC_PEER_IDENTITY")
})

test("limits repeated redemption attempts for one invitation", async () => {
  const value = await invite()
  const peer = makePeerIdentity()
  const invitation = invitationValue(value.url)
  let last: Response | undefined
  for (let attempt = 0; attempt < 11; attempt += 1) {
    const result = await signedRedeem(value.url, peer, { token: randomUUID().replaceAll("-", "_") })
    last = result.response
    // Invalid tokens do not consume the valid invitation and use independent buckets.
    expect(last.status).toBe(400)
  }
  const linkId = randomBytes(32).toString("hex")
  const url = `${new URL(value.url).origin}/api/link/pair`
  const body = JSON.stringify({
    protocolVersion: 1, scope: "usage:sync", token: invitation.token, linkId,
    inviterNodeId: invitation.nodeId, inviterFingerprint: invitation.fingerprint,
    nodeId: peer.nodeId, publicKey: peer.publicKey, fingerprint: fingerprint(peer.publicKey),
    history: {
      budgetStart: "2025-01-01T00:00:00.000Z", coverageFrom: "2025-01-01T00:00:00.000Z", complete: true,
      ...eventFilter([]),
    },
    continuityTag: null, scopeProof: "c".repeat(64),
  })
  const request = new Request(url, { method: "POST", headers: signRequest(url, linkId, body, peer.privateKey), body })
  for (let attempt = 0; attempt < 10; attempt += 1) await redeemPair(new Request(url, { method: "POST", headers: signRequest(url, linkId, body, peer.privateKey), body }), body)
  const limited = await redeemPair(request, body)
  expect(limited.status).toBe(429)
  expect((await limited.json()).error).toBe("SYNC_RATE_LIMIT")
})
