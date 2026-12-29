import { createHash, createHmac, randomBytes } from "node:crypto"
import { getDatabase, withTransaction } from "@rawroute/platform/server/database"
import { currentWorkspaceId, runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { collectionPrefix } from "@rawroute/platform/server/storage-config"
import { mondayInAppTimeZone } from "@rawroute/platform/server/timezone"
import { initializeAiPersistence } from "../local-db"
import { invalidateSyncUsage } from "../analytics"
import { callPeer } from "./peer"
import { cancelSync, wakeSyncWorker } from "./scheduler"
import { ensureSyncSchema } from "./schema"
import { seedAliases } from "./aliases"
import { invalidateDays } from "./source"
import { consumeNonce, signRequest, signResponse, verifyRequest, verifyResponse } from "./crypto"
import { fingerprint, identity, openSecret, sealSecret } from "./identity"
import { postPeer, validateOrigin } from "./transport"
import type { Link } from "./types"

const inviteLifetimeMs = 10 * 60_000
const pairingBodyLimit = 1_200_000
const preflightEventLimit = 100_000
const preflightFilterBitsPerEvent = 48
const preflightFilterHashes = 33
const globalRedeemLimit = 120
const tokenRedeemLimit = 10
const redeemWindowMs = 60_000
const redeemRate = new Map<string, { startedAt: number; count: number }>()
let globalRedeemBucket = { startedAt: 0, count: 0 }
let lastRedeemSweep = 0

type HistoryPreflight = {
  budgetStart: string
  coverageFrom: string
  complete: boolean
  eventIds: string[] | null
}

type PairHistory = {
  budgetStart: string
  coverageFrom: string
  complete: boolean
  eventCount: number
  eventFilter: string | null
  eventFilterBits: number
  eventFilterHashes: number
}

type InvitePayload = {
  token: string
  nodeId: string
  fingerprint: string
  candidateStart: string
}

type PairRequest = {
  protocolVersion: 1
  scope: "usage:sync"
  token: string
  linkId: string
  inviterNodeId: string
  inviterFingerprint: string
  nodeId: string
  publicKey: string
  fingerprint: string
  history: PairHistory
  scopeProof: string
  continuityTag: string | null
}

type PairResult = {
  protocolVersion: 1
  scope: "usage:sync"
  linkId: string
  nodeId: string
  publicKey: string
  fingerprint: string
  peerId: string
  peerKey: string
  origin: string
  syncFrom: string
  generation: number
  secret: string
  continuityTag: string | null
}

function fail(code: string): never {
  throw new Error(code)
}

function assertWorkspaceScope(workspaceId: string) {
  if (!workspaceId || workspaceId.trim() !== workspaceId || currentWorkspaceId() !== workspaceId) fail("SYNC_WORKSPACE_SCOPE")
}

function nowIso() {
  return new Date().toISOString()
}

function canonicalIso(value: unknown): value is string {
  if (typeof value !== "string") return false
  const at = Date.parse(value)
  return Number.isFinite(at) && new Date(at).toISOString() === value
}

function validNodeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{16,128}$/.test(value)
}

function validFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
}

function currentPublicOrigin() {
  const configured = process.env.RAWROUTE_PUBLIC_ORIGIN || process.env.RAWROUTE_PUBLIC_URL
  if (!configured) fail("SYNC_PUBLIC_ORIGIN_REQUIRED")
  let parsed: URL
  try {
    parsed = new URL(configured)
  } catch {
    fail("SYNC_PUBLIC_ORIGIN_INVALID")
  }
  if (parsed!.pathname !== "/" || parsed!.search || parsed!.hash || parsed!.username || parsed!.password) fail("SYNC_PUBLIC_ORIGIN_INVALID")
  return validateOrigin(parsed!.origin)
}

export function publicOrigin() {
  return currentPublicOrigin()
}

function checkLinkRows(db: ReturnType<typeof getDatabase>) {
  return db.query<Link, []>(`SELECT linkId,peerId,peerKey,workspaceId,role,origin,syncFrom,secret,status,generation,createdAt
    FROM sync_links WHERE status = 'active' ORDER BY createdAt DESC LIMIT 2`).all()
}

function linkFromRow(row: Link): Link {
  if (row.role !== "A" && row.role !== "B") fail("SYNC_LINK_INVALID")
  if (row.status !== "active" && row.status !== "revoked") fail("SYNC_LINK_INVALID")
  if (!Number.isSafeInteger(row.generation) || row.generation < 1) fail("SYNC_LINK_INVALID")
  return row
}

function checkNoActiveLink(db: ReturnType<typeof getDatabase>, allowedLinkId?: string) {
  const active = checkLinkRows(db).map(linkFromRow)
  if (active.some(link => link.linkId !== allowedLinkId)) fail("SYNC_ALREADY_LINKED")
  return active.find(link => link.linkId === allowedLinkId)
}

function peerLinkHistory(db: ReturnType<typeof getDatabase>, peerId: string) {
  return db.query<Link, [string]>(`SELECT linkId,peerId,peerKey,workspaceId,role,origin,syncFrom,secret,status,generation,createdAt
    FROM sync_links WHERE peerId = ? ORDER BY generation DESC,createdAt DESC`).all(peerId)
}

function assertPeerHistory(db: ReturnType<typeof getDatabase>, workspaceId: string, peerId: string, peerFingerprint: string, role: Link["role"]) {
  const rows = peerLinkHistory(db, peerId)
  if (rows.some(row => row.workspaceId !== workspaceId)) fail("SYNC_PEER_SCOPE")
  if (rows.some(row => fingerprint(row.peerKey) !== peerFingerprint || row.role !== role)) fail("SYNC_PEER_IDENTITY")
  if (rows.some(row => openSecret(row.secret) !== openSecret(rows[0]!.secret))) fail("SYNC_LINK_CONTINUITY")
  return rows[0]
}

function continuityTag(secret: string, localNodeId: string, peerNodeId: string) {
  const nodes = [localNodeId, peerNodeId].sort()
  return createHmac("sha256", secret)
    .update("rawroute-sync-continuity-v1\0", "utf8").update(nodes[0]!, "utf8").update("\0", "utf8")
    .update(nodes[1]!, "utf8").digest("hex")
}

function databaseBudgetStart(db: ReturnType<typeof getDatabase>, workspaceId: string, at: string) {
  const prefix = collectionPrefix(db)
  const windowPath = `${prefix}_workspaces/${workspaceId}/budgetWindows/current`
  const windowDocument = db.query<{ data: string }, [string]>("SELECT data FROM rawroute_documents WHERE path = ?").get(windowPath)
  let budgetStart = mondayInAppTimeZone(new Date(at)).toISOString()
  let validWindow = true

  if (windowDocument) {
    let window: Record<string, unknown>
    try {
      window = JSON.parse(windowDocument.data) as Record<string, unknown>
    } catch {
      window = {}
    }
    const bypass = window.bypassLimits === true && typeof window.bypassSessionId === "string" && window.bypassSessionId.length > 0
    let value = window.start
    if (bypass) {
      const sessionPath = `${prefix}_workspaces/${workspaceId}/budgetBypassSessions/${window.bypassSessionId as string}`
      const sessionDocument = db.query<{ data: string }, [string]>("SELECT data FROM rawroute_documents WHERE path = ?").get(sessionPath)
      try {
        value = sessionDocument ? (JSON.parse(sessionDocument.data) as Record<string, unknown>).startedAt : undefined
      } catch {
        value = undefined
      }
    }
    if (canonicalIso(value) && value <= at) budgetStart = value
    else validWindow = false
  }

  return { budgetStart, validWindow }
}

function databaseHistoryPreflight(db: ReturnType<typeof getDatabase>, workspaceId: string, at = nowIso(), requestedFrom?: string): HistoryPreflight {
  const { budgetStart, validWindow } = databaseBudgetStart(db, workspaceId, at)

  const historyFrom = canonicalIso(requestedFrom) && requestedFrom < budgetStart ? requestedFrom : budgetStart
  const prefix = collectionPrefix(db)
  const collection = `${prefix}_workspaces/${workspaceId}/usageEvents`
  let rows: Array<{ document_id: string; completedAt: string | null }> = []
  let complete = validWindow
  try {
    const archived = db.query<{ found: number }, [string, string, string]>(`SELECT 1 AS found FROM usage_projection_history
      WHERE workspaceId = ? AND disposition = 'included'
      AND (bucketStart IS NULL OR bucketStart < ?) AND (bucketEnd IS NULL OR bucketEnd > ?) LIMIT 1`).get(workspaceId, at, historyFrom)
    if (archived) complete = false
    rows = db.query<{ document_id: string; completedAt: string | null }, [string, string, string, number]>(`SELECT document_id,json_extract(data, '$.completedAt') AS completedAt FROM rawroute_documents
      WHERE collection_path = ? AND json_extract(data, '$.completedAt') >= ? AND json_extract(data, '$.completedAt') < ?
      ORDER BY document_id COLLATE BINARY LIMIT ?`).all(collection, historyFrom, at, preflightEventLimit + 1)
  } catch {
    complete = false
  }

  const eventIds: string[] = []
  if (rows.length > preflightEventLimit) complete = false
  for (const row of rows) {
    if (!row.document_id || !canonicalIso(row.completedAt) || row.completedAt < historyFrom || row.completedAt >= at) {
      complete = false
      break
    }
    if (rows.length <= preflightEventLimit) eventIds.push(row.document_id)
  }

  return { budgetStart, coverageFrom: historyFrom, complete, eventIds: complete ? eventIds : null }
}

function makeEventFilter(eventIds: string[]) {
  if (eventIds.length === 0) return { eventFilter: "", eventFilterBits: 0, eventFilterHashes: 0 }
  const bitCount = Math.ceil(eventIds.length * preflightFilterBitsPerEvent / 8) * 8
  const bytes = Buffer.alloc(bitCount / 8)
  for (const id of eventIds) {
    const hash = createHash("sha256").update(id, "utf8").digest()
    const first = hash.readUInt32BE(0)
    const step = (hash.readUInt32BE(4) | 1) >>> 0
    for (let index = 0; index < preflightFilterHashes; index += 1) {
      const bit = (first + index * step) % bitCount
      bytes[Math.floor(bit / 8)]! |= 1 << (bit % 8)
    }
  }
  return { eventFilter: bytes.toString("base64url"), eventFilterBits: bitCount, eventFilterHashes: preflightFilterHashes }
}

function pairHistory(history: HistoryPreflight): PairHistory {
  if (!history.complete || !history.eventIds) {
    return { budgetStart: history.budgetStart, coverageFrom: history.coverageFrom, complete: false,
      eventCount: 0, eventFilter: null, eventFilterBits: 0, eventFilterHashes: 0 }
  }
  return {
    budgetStart: history.budgetStart,
    coverageFrom: history.coverageFrom,
    complete: true,
    eventCount: history.eventIds.length,
    ...makeEventFilter(history.eventIds),
  }
}

function eventFilterMatcher(history: PairHistory) {
  if (!history.complete || history.eventCount === 0 || !history.eventFilter) return () => false
  const bytes = Buffer.from(history.eventFilter, "base64url")
  return (eventId: string) => {
    const hash = createHash("sha256").update(eventId, "utf8").digest()
    const first = hash.readUInt32BE(0)
    const step = (hash.readUInt32BE(4) | 1) >>> 0
    for (let index = 0; index < history.eventFilterHashes; index += 1) {
      const bit = (first + index * step) % history.eventFilterBits
      if ((bytes[Math.floor(bit / 8)]! & (1 << (bit % 8))) === 0) return false
    }
    return true
  }
}

function historySyncFrom(left: HistoryPreflight, right: PairHistory, pairedAt: string) {
  if (!left.complete || !right.complete || !left.eventIds) return pairedAt
  const earliest = left.budgetStart < right.budgetStart ? left.budgetStart : right.budgetStart
  if (left.coverageFrom > earliest || right.coverageFrom > earliest) return pairedAt
  const matchesPeer = eventFilterMatcher(right)
  if (left.eventIds.some(matchesPeer)) return pairedAt
  return earliest
}

function decodeInvite(urlValue: string) {
  let url: URL
  try {
    url = new URL(urlValue)
  } catch {
    fail("SYNC_INVITE_INVALID")
  }
  if (url!.protocol !== "https:" || url!.username || url!.password || url!.port && url!.port !== "443" || url!.pathname !== "/pair" || url!.search) fail("SYNC_INVITE_INVALID")
  const origin = validateOrigin(url!.origin)
  const fragment = url!.hash.slice(1)
  if (!fragment || fragment.length > 8_192 || !/^[A-Za-z0-9_-]+$/.test(fragment)) fail("SYNC_INVITE_INVALID")
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(fragment, "base64url").toString("utf8"))
  } catch {
    fail("SYNC_INVITE_INVALID")
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("SYNC_INVITE_INVALID")
  const invite = value as Record<string, unknown>
  if (typeof invite.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(invite.token)
    || !validNodeId(invite.nodeId) || !validFingerprint(invite.fingerprint)
    || !canonicalIso(invite.candidateStart) || invite.candidateStart > nowIso()) fail("SYNC_INVITE_INVALID")
  return { origin, invite: invite as unknown as InvitePayload }
}

function makeLinkId(token: string, nodeId: string, workspaceId: string, privateKey: string) {
  return createHmac("sha256", Buffer.from(privateKey, "base64"))
    .update("rawroute-sync-link-v1\0", "utf8").update(token, "utf8").update("\0", "utf8")
    .update(nodeId, "utf8").update("\0", "utf8").update(workspaceId, "utf8").digest("hex")
}

function jsonResponse(value: unknown) {
  return JSON.stringify(value)
}

function pairErrorResponse(request: Request, pair: PairRequest, error: unknown, local?: ReturnType<typeof identity>) {
  const code = errorCode(error)
  const status = errorStatus(code)
  const body = jsonResponse({ error: code, protocolVersion: 1, scope: "usage:sync", linkId: pair.linkId,
    nodeId: local?.nodeId || pair.inviterNodeId, publicKey: local?.publicKey || "",
    fingerprint: local ? fingerprint(local.publicKey) : pair.inviterFingerprint })
  if (!local) return Response.json(JSON.parse(body), { status })
  const headers = signResponse(request, status, body, local.privateKey)
  headers.set("content-type", "application/json")
  return new Response(body, { status, headers })
}

async function readLimited(response: Response, limit = pairingBodyLimit) {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel()
        fail("SYNC_BODY_TOO_LARGE")
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(result)
}

function checkGlobalRedeemRate() {
  const now = Date.now()
  if (now - globalRedeemBucket.startedAt >= redeemWindowMs) globalRedeemBucket = { startedAt: now, count: 0 }
  globalRedeemBucket.count += 1
  if (globalRedeemBucket.count > globalRedeemLimit) fail("SYNC_RATE_LIMIT")

  if (now - lastRedeemSweep >= redeemWindowMs) {
    for (const [key, bucket] of redeemRate) if (now - bucket.startedAt >= redeemWindowMs) redeemRate.delete(key)
    lastRedeemSweep = now
  }
}

function checkTokenRedeemRate(token: string) {
  const now = Date.now()
  const digest = createHash("sha256").update(token, "utf8").digest("hex")
  const current = redeemRate.get(digest)
  if (!current || now - current.startedAt >= redeemWindowMs) redeemRate.set(digest, { startedAt: now, count: 1 })
  else {
    current.count += 1
    if (current.count > tokenRedeemLimit) fail("SYNC_RATE_LIMIT")
  }
}

function errorCode(error: unknown) {
  const message = error instanceof Error ? error.message : ""
  return /^SYNC_[A-Z0-9_]+$/.test(message) ? message : "SYNC_PAIR_FAILED"
}

function errorStatus(code: string) {
  if (code === "SYNC_RATE_LIMIT") return 429
  if (code.includes("SIGNATURE") || code.includes("AUTH") || code.includes("NONCE")) return 401
  if (["SYNC_ALREADY_LINKED", "SYNC_INVITE_USED", "SYNC_PEER_SCOPE", "SYNC_PEER_IDENTITY", "SYNC_LINK_CONTINUITY"].includes(code)) return 409
  return 400
}

function parsePairRequest(body: string): PairRequest {
  if (new TextEncoder().encode(body).byteLength > pairingBodyLimit) fail("SYNC_BODY_TOO_LARGE")
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    fail("SYNC_PAIR_INVALID")
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("SYNC_PAIR_INVALID")
  const request = value as Record<string, unknown>
  if (request.protocolVersion !== 1 || request.scope !== "usage:sync"
    || typeof request.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(request.token)
    || typeof request.linkId !== "string" || !/^[a-f0-9]{64}$/.test(request.linkId)
    || !validNodeId(request.inviterNodeId) || !validFingerprint(request.inviterFingerprint)
    || !validNodeId(request.nodeId) || typeof request.publicKey !== "string" || request.publicKey.length > 1_024
    || !validFingerprint(request.fingerprint)
    || !validFingerprint(request.scopeProof)
    || request.continuityTag !== null && (typeof request.continuityTag !== "string" || !/^[a-f0-9]{64}$/.test(request.continuityTag))) fail("SYNC_PAIR_INVALID")
  if (!request.history || typeof request.history !== "object" || Array.isArray(request.history)) fail("SYNC_PAIR_INVALID")
  const history = request.history as Record<string, unknown>
  if (!canonicalIso(history.budgetStart) || !canonicalIso(history.coverageFrom) || history.coverageFrom > history.budgetStart
    || history.budgetStart > nowIso() || typeof history.complete !== "boolean") fail("SYNC_PAIR_INVALID")
  if (!Number.isSafeInteger(history.eventCount) || (history.eventCount as number) < 0 || (history.eventCount as number) > preflightEventLimit) fail("SYNC_PAIR_INVALID")
  if (history.complete) {
    const eventCount = history.eventCount as number
    const expectedBits = eventCount === 0 ? 0 : Math.ceil(eventCount * preflightFilterBitsPerEvent / 8) * 8
    const expectedHashes = eventCount === 0 ? 0 : preflightFilterHashes
    if (history.eventFilterBits !== expectedBits || history.eventFilterHashes !== expectedHashes
      || typeof history.eventFilter !== "string" || !/^[A-Za-z0-9_-]*$/.test(history.eventFilter)) fail("SYNC_PAIR_INVALID")
    const filter = Buffer.from(history.eventFilter, "base64url")
    if (filter.byteLength !== expectedBits / 8 || filter.toString("base64url") !== history.eventFilter) fail("SYNC_PAIR_INVALID")
  } else if (history.eventCount !== 0 || history.eventFilter !== null || history.eventFilterBits !== 0 || history.eventFilterHashes !== 0) {
    fail("SYNC_PAIR_INVALID")
  }
  return request as unknown as PairRequest
}

function storedPairResult(raw: string): PairResult {
  let result: unknown
  try {
    result = JSON.parse(raw)
  } catch {
    fail("SYNC_PAIR_RESULT_INVALID")
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) fail("SYNC_PAIR_RESULT_INVALID")
  const value = result as Record<string, unknown>
  if (value.protocolVersion !== 1 || value.scope !== "usage:sync" || typeof value.linkId !== "string"
    || !validNodeId(value.nodeId) || typeof value.publicKey !== "string" || !validFingerprint(value.fingerprint)
    || !validNodeId(value.peerId) || typeof value.peerKey !== "string" || typeof value.origin !== "string"
    || !canonicalIso(value.syncFrom) || !Number.isSafeInteger(value.generation) || typeof value.secret !== "string"
    || value.continuityTag !== null && (typeof value.continuityTag !== "string" || !/^[a-f0-9]{64}$/.test(value.continuityTag))) fail("SYNC_PAIR_RESULT_INVALID")
  return value as unknown as PairResult
}

function resultForReply(result: PairResult): PairResult {
  return { ...result, secret: openSecret(result.secret) }
}

export async function createInvite(workspaceId: string): Promise<{ url: string; expiresAt: string }> {
  assertWorkspaceScope(workspaceId)
  initializeAiPersistence()
  const origin = publicOrigin()
  const token = randomBytes(32).toString("base64url")
  const digest = createHash("sha256").update(token, "utf8").digest("hex")
  const expiresAt = new Date(Date.now() + inviteLifetimeMs).toISOString()
  let invitation!: InvitePayload

  await runInWorkspace({ id: workspaceId }, () => withTransaction(async () => {
    const db = getDatabase()
    ensureSyncSchema(db, false)
    if (checkLinkRows(db).length) fail("SYNC_ALREADY_LINKED")
    const local = identity(db)
    const candidateStart = databaseBudgetStart(db, workspaceId, nowIso()).budgetStart
    db.query("DELETE FROM sync_invites WHERE redeemer IS NULL").run()
    invitation = { token, nodeId: local.nodeId, fingerprint: fingerprint(local.publicKey), candidateStart }
    db.query("INSERT INTO sync_invites (digest,workspaceId,expiresAt,redeemer,linkId,result) VALUES (?,?,?,NULL,NULL,NULL)").run(digest, workspaceId, expiresAt)
  }))

  const fragment = Buffer.from(JSON.stringify(invitation), "utf8").toString("base64url")
  return { url: `${origin}/pair#${fragment}`, expiresAt }
}

export async function joinServer(workspaceId: string, url: string): Promise<void> {
  assertWorkspaceScope(workspaceId)
  if (typeof url !== "string" || url.length > 16_384) fail("SYNC_INVITE_INVALID")
  initializeAiPersistence()
  const { origin, invite } = decodeInvite(url)
  let localIdentity!: ReturnType<typeof identity>
  let history!: HistoryPreflight
  let priorLink: Link | undefined

  await runInWorkspace({ id: workspaceId }, () => withTransaction(async () => {
    const db = getDatabase()
    ensureSyncSchema(db, false)
    const active = checkNoActiveLink(db)
    if (active) {
      if (active.role === "B" && active.workspaceId === workspaceId && active.peerId === invite.nodeId && active.origin === origin) {
        if (fingerprint(active.peerKey) !== invite.fingerprint) fail("SYNC_PEER_IDENTITY")
        priorLink = active
        return
      }
      fail("SYNC_ALREADY_LINKED")
    }
    localIdentity = identity(db)
    if (invite.nodeId === localIdentity.nodeId) fail("SYNC_SELF_LINK")
    const prior = assertPeerHistory(db, workspaceId, invite.nodeId, invite.fingerprint, "B")
    history = databaseHistoryPreflight(db, workspaceId, nowIso(), invite.candidateStart)
    if (prior) history = databaseHistoryPreflight(db, workspaceId, nowIso(), prior.syncFrom)
  }))
  if (priorLink) {
    wakeSyncWorker()
    return
  }

  const prior = await runInWorkspace({ id: workspaceId }, () => withTransaction(async () =>
    assertPeerHistory(getDatabase(), workspaceId, invite.nodeId, invite.fingerprint, "B")))
  const priorSecret = prior ? openSecret(prior.secret) : undefined
  const continuity = priorSecret ? continuityTag(priorSecret, localIdentity.nodeId, invite.nodeId) : null
  const linkId = makeLinkId(invite.token, localIdentity.nodeId, workspaceId, localIdentity.privateKey)
  const requestBody: PairRequest = {
    protocolVersion: 1,
    scope: "usage:sync",
    token: invite.token,
    linkId,
    inviterNodeId: invite.nodeId,
    inviterFingerprint: invite.fingerprint,
    nodeId: localIdentity.nodeId,
    publicKey: localIdentity.publicKey,
    fingerprint: fingerprint(localIdentity.publicKey),
    history: pairHistory(history),
    // Remains stable even if A commits and the first reply never reaches B.
    // Opaque outside this installation; never disclose the workspace ID.
    scopeProof: createHmac("sha256", localIdentity.privateKey).update(JSON.stringify(["sync-scope-v1", invite.nodeId, workspaceId])).digest("hex"),
    continuityTag: continuity,
  }
  const body = JSON.stringify(requestBody)
  const requestUrl = `${origin}/api/link/pair`
  const headers = signRequest(requestUrl, linkId, body, localIdentity.privateKey)
  headers.set("content-type", "application/json")
  const request = new Request(requestUrl, { method: "POST", headers, body })
  const response = await postPeer(request)
  const responseBody = await readLimited(response)
  let reply: unknown
  try {
    reply = JSON.parse(responseBody)
  } catch {
    fail("SYNC_PAIR_RESPONSE_INVALID")
  }
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) fail("SYNC_PAIR_RESPONSE_INVALID")
  const rawReply = reply as Record<string, unknown>
  if (typeof rawReply.publicKey !== "string" || fingerprint(rawReply.publicKey) !== invite.fingerprint) fail("SYNC_PAIR_REJECTED")
  const nonce = verifyResponse(request, response, responseBody, rawReply.publicKey)
  if (!response.ok) fail(typeof rawReply.error === "string" && /^SYNC_[A-Z0-9_]+$/.test(rawReply.error) ? rawReply.error : "SYNC_PAIR_REJECTED")
  const result = rawReply as unknown as PairResult
  if (result.protocolVersion !== 1 || result.scope !== "usage:sync" || result.linkId !== linkId
    || result.nodeId !== invite.nodeId || result.fingerprint !== invite.fingerprint
    || result.peerId !== localIdentity.nodeId || result.peerKey !== localIdentity.publicKey
    || result.origin !== origin || !canonicalIso(result.syncFrom) || !Number.isSafeInteger(result.generation)
    || typeof result.secret !== "string" || result.secret.length < 32 || result.continuityTag !== continuity) fail("SYNC_PAIR_RESPONSE_INVALID")

  let link!: Link
  await runInWorkspace({ id: workspaceId }, () => withTransaction(async client => {
    const db = getDatabase()
    ensureSyncSchema(db, false)
    const active = checkNoActiveLink(db, linkId)
    if (active) {
      if (active.role !== "B" || active.peerId !== result.nodeId || active.origin !== origin) fail("SYNC_ALREADY_LINKED")
      link = active
      consumeNonce(db, linkId, nonce.nonce, nonce.expiresAt)
      return
    }
    const prior = assertPeerHistory(db, workspaceId, result.nodeId, fingerprint(result.publicKey), "B")
    if (prior && prior.peerKey !== result.publicKey) fail("SYNC_PEER_IDENTITY")
    if (prior && (prior.syncFrom !== result.syncFrom || openSecret(prior.secret) !== result.secret)) fail("SYNC_HISTORY_BOUNDARY")
    const generation = (db.query<{ generation: number }, [string]>("SELECT COALESCE(MAX(generation),0) AS generation FROM sync_links WHERE workspaceId = ?").get(workspaceId)?.generation || 0) + 1
    const createdAt = nowIso()
    link = {
      linkId,
      peerId: result.nodeId,
      peerKey: result.publicKey,
      workspaceId,
      role: "B",
      origin,
      syncFrom: result.syncFrom,
      secret: sealSecret(result.secret),
      status: "active",
      generation,
      createdAt,
    }
    consumeNonce(db, linkId, nonce.nonce, nonce.expiresAt)
    db.query(`INSERT INTO sync_links (linkId,peerId,peerKey,workspaceId,role,origin,syncFrom,secret,status,generation,createdAt)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(link.linkId, link.peerId, link.peerKey, link.workspaceId, link.role, link.origin, link.syncFrom, link.secret, link.status, link.generation, link.createdAt)
    seedAliases(db, link)
    invalidateDays(db, workspaceId)
    client.afterCommit(() => invalidateSyncUsage(workspaceId))
  }))
  wakeSyncWorker()
}

export async function redeemPair(request: Request, body: string): Promise<Response> {
  let pair: PairRequest
  try {
    checkGlobalRedeemRate()
    if (new TextEncoder().encode(body).byteLength > pairingBodyLimit) fail("SYNC_BODY_TOO_LARGE")
    const target = new URL(request.url)
    if (request.method !== "POST" || target.pathname !== "/api/link/pair" || target.search || target.hash) fail("SYNC_PAIR_INVALID")
    pair = parsePairRequest(body)
    checkTokenRedeemRate(pair.token)
  } catch (error) {
    const code = errorCode(error)
    return Response.json({ error: code }, { status: errorStatus(code) })
  }

  let verification: ReturnType<typeof verifyRequest>
  try {
    if (fingerprint(pair.publicKey) !== pair.fingerprint) fail("SYNC_PEER_IDENTITY")
    verification = verifyRequest(request, body, pair.publicKey, pair.linkId)
  } catch (error) {
    const code = errorCode(error)
    return Response.json({ error: code }, { status: errorStatus(code) })
  }

  initializeAiPersistence()
  let localIdentity!: ReturnType<typeof identity>
  let result!: PairResult
  try {
    const digest = createHash("sha256").update(pair.token, "utf8").digest("hex")
    let workspaceId: string | undefined
    await withTransaction(async () => {
      const db = getDatabase()
      ensureSyncSchema(db, false)
      localIdentity = identity(db)
      if (pair.nodeId === localIdentity.nodeId) fail("SYNC_SELF_LINK")
      if (pair.inviterNodeId !== localIdentity.nodeId || pair.inviterFingerprint !== fingerprint(localIdentity.publicKey)) fail("SYNC_INVITE_TARGET_MISMATCH")
      workspaceId = db.query<{ workspaceId: string }, [string]>("SELECT workspaceId FROM sync_invites WHERE digest = ?").get(digest)?.workspaceId
      if (!workspaceId) fail("SYNC_INVITE_INVALID")
    })

    await runInWorkspace({ id: workspaceId! }, () => withTransaction(async client => {
      const db = getDatabase()
      ensureSyncSchema(db, false)
      localIdentity = identity(db)
      const invite = db.query<{ digest: string; workspaceId: string; expiresAt: string; redeemer: string | null; linkId: string | null; result: string | null }, [string]>(
        "SELECT digest,workspaceId,expiresAt,redeemer,linkId,result FROM sync_invites WHERE digest = ?",
      ).get(digest)
      if (!invite) fail("SYNC_INVITE_INVALID")
      if (invite.workspaceId !== workspaceId) fail("SYNC_INVITE_INVALID")
      if (invite.redeemer !== null) {
        if (invite.redeemer !== pair.nodeId || invite.linkId !== pair.linkId || !invite.result) fail("SYNC_INVITE_USED")
        const { scopeProof, ...stored } = storedPairResult(invite.result) as PairResult & { scopeProof: string }
        if (scopeProof !== pair.scopeProof) fail("SYNC_INVITE_USED")
        if (stored.peerKey !== pair.publicKey || stored.peerId !== pair.nodeId || stored.continuityTag !== pair.continuityTag) fail("SYNC_INVITE_USED")
        const localLink = db.query<Link, [string]>(`SELECT linkId,peerId,peerKey,workspaceId,role,origin,syncFrom,secret,status,generation,createdAt
          FROM sync_links WHERE linkId = ?`).get(pair.linkId)
        if (!localLink || localLink.status !== "active" || localLink.peerKey !== pair.publicKey) fail("SYNC_LINK_REVOKED")
        consumeNonce(db, pair.linkId, verification.nonce, verification.expiresAt)
        result = resultForReply(stored)
        return
      }
      if (invite.expiresAt <= nowIso()) fail("SYNC_INVITE_EXPIRED")
      if (db.query("SELECT 1 FROM sync_links WHERE status = 'active' LIMIT 1").get()) fail("SYNC_ALREADY_LINKED")
      const previous = assertPeerHistory(db, invite.workspaceId, pair.nodeId, pair.fingerprint, "A")
      if (previous && previous.peerKey !== pair.publicKey) fail("SYNC_PEER_IDENTITY")
      const expectedContinuity = previous
        ? continuityTag(openSecret(previous.secret), localIdentity.nodeId, pair.nodeId)
        : null
      if (previous) {
        const receipt = db.query<{ proof: string }, [string]>("SELECT json_extract(result,'$.scopeProof') AS proof FROM sync_invites WHERE linkId=?").get(previous.linkId)
        if (receipt?.proof !== pair.scopeProof) fail("SYNC_PEER_SCOPE")
      }
      if (pair.continuityTag !== expectedContinuity) {
        // Allow a new admin invitation to recover an unconfirmed first join
        // only for the same signer and workspace. Once any sync began the
        // shared secret is mandatory, even after revocation or restoration.
        if (!previous || pair.continuityTag !== null || db.query(`SELECT 1 FROM sync_links l
          WHERE l.peerId=? AND (EXISTS (SELECT 1 FROM sync_runs r WHERE r.linkId=l.linkId) OR EXISTS (
            SELECT 1 FROM sync_invites i WHERE i.linkId=l.linkId AND json_extract(i.result,'$.confirmed')=1)) LIMIT 1`).get(pair.nodeId)) fail("SYNC_LINK_CONTINUITY")
      }
      const pairedAt = nowIso()
      const localHistory = databaseHistoryPreflight(db, invite.workspaceId, pairedAt, pair.history.budgetStart)
      const proposedSyncFrom = historySyncFrom(localHistory, pair.history, pairedAt)
      const syncFrom = previous?.syncFrom || proposedSyncFrom
      if (!canonicalIso(syncFrom) || syncFrom > pairedAt) fail("SYNC_HISTORY_BOUNDARY")
      const generation = (db.query<{ generation: number }, [string]>("SELECT COALESCE(MAX(generation),0) AS generation FROM sync_links WHERE workspaceId = ?").get(invite.workspaceId)?.generation || 0) + 1
      const secret = previous ? openSecret(previous.secret) : randomBytes(32).toString("base64url")
      const storedSecret = sealSecret(secret)
      const createdAt = pairedAt
      const localLink: Link = {
        linkId: pair.linkId,
        peerId: pair.nodeId,
        peerKey: pair.publicKey,
        workspaceId: invite.workspaceId,
        role: "A",
        origin: publicOrigin(),
        syncFrom,
        secret: storedSecret,
        status: "active",
        generation,
        createdAt,
      }
      result = {
        protocolVersion: 1,
        scope: "usage:sync",
        linkId: pair.linkId,
        nodeId: localIdentity.nodeId,
        publicKey: localIdentity.publicKey,
        fingerprint: fingerprint(localIdentity.publicKey),
        peerId: pair.nodeId,
        peerKey: pair.publicKey,
        origin: localLink.origin,
        syncFrom,
        generation,
        secret,
        continuityTag: pair.continuityTag,
      }
      const storedResult = { ...result, secret: storedSecret, scopeProof: pair.scopeProof }
      db.query(`INSERT INTO sync_links (linkId,peerId,peerKey,workspaceId,role,origin,syncFrom,secret,status,generation,createdAt)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(localLink.linkId, localLink.peerId, localLink.peerKey, localLink.workspaceId, localLink.role,
        localLink.origin, localLink.syncFrom, localLink.secret, localLink.status, localLink.generation, localLink.createdAt)
      seedAliases(db, localLink)
      invalidateDays(db, invite.workspaceId)
      consumeNonce(db, pair.linkId, verification.nonce, verification.expiresAt)
      db.query("UPDATE sync_invites SET redeemer = ?, linkId = ?, result = ? WHERE digest = ? AND redeemer IS NULL")
        .run(pair.nodeId, pair.linkId, JSON.stringify(storedResult), digest)
      db.query("DELETE FROM sync_invites WHERE redeemer IS NULL").run()
      client.afterCommit(() => invalidateSyncUsage(invite.workspaceId))
    }))
  } catch (error) {
    return pairErrorResponse(request, pair, error, localIdentity)
  }

  const responseBody = jsonResponse(result)
  const headers = signResponse(request, 200, responseBody, localIdentity.privateKey)
  headers.set("content-type", "application/json")
  return new Response(responseBody, { status: 200, headers })
}

export async function unlinkServer(workspaceId: string): Promise<void> {
  assertWorkspaceScope(workspaceId)
  initializeAiPersistence()
  let revoked: Link | undefined
  await runInWorkspace({ id: workspaceId }, () => withTransaction(async () => {
    const db = getDatabase()
    ensureSyncSchema(db, false)
    const row = db.query<Link, [string]>(`SELECT linkId,peerId,peerKey,workspaceId,role,origin,syncFrom,secret,status,generation,createdAt
      FROM sync_links WHERE workspaceId = ? AND status = 'active' LIMIT 1`).get(workspaceId)
    if (!row) return
    const link = linkFromRow(row)
    db.query("UPDATE sync_links SET status = 'revoked', generation = generation + 1 WHERE linkId = ? AND generation = ? AND status = 'active'").run(link.linkId, link.generation)
    revoked = { ...link, status: "revoked", generation: link.generation + 1 }
  }))
  if (!revoked) return
  cancelSync(revoked.linkId)
  if (revoked.role === "B") {
    try {
      await callPeer(revoked, "revoke", { protocolVersion: 1, linkId: revoked.linkId })
    } catch {
      // Local revocation has already taken effect. A remote outage must not restore access.
    }
  }
}

export async function acceptRevoke(link: Link): Promise<void> {
  if (link.role !== "A") fail("SYNC_REVOKE_ROLE")
  initializeAiPersistence()
  let changed = false
  await runInWorkspace({ id: link.workspaceId }, () => withTransaction(async () => {
    const db = getDatabase()
    ensureSyncSchema(db, false)
    const result = db.query("UPDATE sync_links SET status = 'revoked', generation = generation + 1 WHERE linkId = ? AND generation = ? AND status = 'active'").run(link.linkId, link.generation)
    changed = result.changes > 0
    if (changed) db.run("UPDATE sync_invites SET result=json_set(result,'$.confirmed',1) WHERE linkId=?", [link.linkId])
  }))
  if (changed) cancelSync(link.linkId)
}
