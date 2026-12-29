import { getDatabase, withTransaction } from "@rawroute/platform/server/database"

import { boundedBody } from "../realtime-body"
import { validateManifest, validatePage, validatePull, validateRun } from "./wire"
import { signRequest, signResponse, verifyRequest, verifyResponse, consumeNonce } from "./crypto"
import { identity } from "./identity"
import { postPeer, validateOrigin } from "./transport"
import { manifest as sourceManifest, pullPage } from "./source"
import { stagePage } from "./staging"
import type { Link, Manifest, Page, Run } from "./types"

const PROTOCOL_VERSION = 1
const MAX_BODY_BYTES = 1024 * 1024
const REQUEST_TIMEOUT_MS = 30_000
const ACTIONS = new Set(["manifest", "push", "pull", "revoke"])
const SYNC_ERRORS = new Set([
  "SYNC_VERSION",
  "SYNC_REVOKED",
  "SYNC_IDENTITY",
  "SYNC_REVISION",
  "SYNC_COMPLETED",
  "SYNC_CONFLICT",
  "SYNC_SIZE",
  "SYNC_INVALID",
  "SYNC_UNAVAILABLE",
  "SYNC_TIMEOUT",
])

type PeerAction = "manifest" | "push" | "pull" | "revoke"
type ManifestPhase = "push" | "pull" | "done"

function fail(code: string): never {
  throw new Error(code)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorCode(error: unknown) {
  const value = error instanceof Error ? error.message : ""
  if (value === "SYNC_BODY_TOO_LARGE") return "SYNC_SIZE"
  if (value === "SYNC_ORIGIN_INVALID" || value === "SYNC_DNS_NON_PUBLIC" || value === "SYNC_REQUEST_INVALID") return "SYNC_IDENTITY"
  if (value === "SYNC_DNS_FAILED" || value === "SYNC_PEER_UNAVAILABLE") return "SYNC_UNAVAILABLE"
  if (value === "SYNC_CURSOR" || value === "SYNC_CUTOFF" || value === "SYNC_PROTOCOL") return "SYNC_INVALID"
  return SYNC_ERRORS.has(value) ? value : "SYNC_UNAVAILABLE"
}

function statusFor(code: string) {
  if (code === "SYNC_VERSION") return 426
  if (code === "SYNC_REVOKED") return 410
  if (code === "SYNC_IDENTITY") return 401
  if (code === "SYNC_REVISION" || code === "SYNC_CONFLICT" || code === "SYNC_COMPLETED") return 409
  if (code === "SYNC_SIZE") return 413
  if (code === "SYNC_INVALID") return 400
  return 503
}

function jsonBody(value: unknown) {
  try {
    const body = JSON.stringify(value)
    if (typeof body !== "string") fail("SYNC_INVALID")
    return body
  } catch {
    fail("SYNC_INVALID")
  }
}

function jsonResponse(value: unknown, status = 200, headers?: HeadersInit) {
  return new Response(jsonBody(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...Object.fromEntries(new Headers(headers)) },
  })
}

async function boundedText(response: Response | Request, signal?: AbortSignal) {
  const contentLength = response.headers.get("content-length")
  if (contentLength && Number(contentLength) > MAX_BODY_BYTES) fail("SYNC_SIZE")
  const bytes = await boundedBody(response, MAX_BODY_BYTES, signal)
  if (!bytes) {
    if (response.body) fail("SYNC_SIZE")
    return ""
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    fail("SYNC_INVALID")
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    fail("SYNC_INVALID")
  }
}

function assertVersionAndLink(body: Record<string, unknown>, link: Link): asserts body is Record<string, unknown> & { protocolVersion: number; linkId: string } {
  if (body.linkId !== link.linkId) fail("SYNC_IDENTITY")
  if (body.protocolVersion !== PROTOCOL_VERSION) fail("SYNC_VERSION")
}

function validateLinkRow(value: unknown): Link | undefined {
  if (!isRecord(value)) return undefined
  const strings = ["linkId", "peerId", "peerKey", "workspaceId", "origin", "syncFrom", "secret", "createdAt"] as const
  if (strings.some(key => typeof value[key] !== "string")) return undefined
  if (value.role !== "A" && value.role !== "B") return undefined
  if (value.status !== "active" && value.status !== "revoked") return undefined
  if (typeof value.generation !== "number" || !Number.isSafeInteger(value.generation)) return undefined
  return value as unknown as Link
}

async function findLink(linkId: string) {
  return withTransaction(async () => {
    const row = getDatabase().query("SELECT linkId, peerId, peerKey, workspaceId, role, origin, syncFrom, secret, status, generation, createdAt FROM sync_links WHERE linkId = ?").get(linkId)
    return validateLinkRow(row)
  })
}

async function persistNonce(linkId: string, nonce: string, expiresAt: string) {
  await withTransaction(async () => consumeNonce(getDatabase(), linkId, nonce, expiresAt))
}

async function signedResponse(request: Request, value: unknown, status = 200) {
  const body = jsonBody(value)
  const headers = signResponse(request, status, body, identity(getDatabase()).privateKey)
  headers.set("content-type", "application/json; charset=utf-8")
  return new Response(body, { status, headers })
}

async function signedError(request: Request, code: string) {
  try {
    return await signedResponse(request, { error: code }, statusFor(code))
  } catch {
    return jsonResponse({ error: code }, statusFor(code))
  }
}

function outboundBody(action: PeerAction, payload: unknown, link: Link) {
  if (action === "revoke") return { protocolVersion: PROTOCOL_VERSION, linkId: link.linkId }
  if (!isRecord(payload)) fail("SYNC_INVALID")
  if (payload.linkId !== undefined && payload.linkId !== link.linkId) fail("SYNC_IDENTITY")
  return { ...payload, linkId: link.linkId }
}

function checkedAck(value: unknown) {
  if (!isRecord(value) || value.ok !== true) fail("SYNC_INVALID")
  return value
}

function sameDay(value: unknown, expected: unknown) {
  return isRecord(value) && isRecord(expected) && value.day === expected.day && value.revision === expected.revision
    && value.count === expected.count && value.digest === expected.digest
}

/** Send one signed peer request and authenticate its request-bound response. */
export async function callPeer(link: Link, action: PeerAction, payload: unknown, signal?: AbortSignal): Promise<unknown> {
  if (!ACTIONS.has(action)) fail("SYNC_INVALID")
  if (link.status === "revoked" && action !== "revoke") fail("SYNC_REVOKED")
  if (link.role !== "B") fail("SYNC_IDENTITY")

  const body = jsonBody(outboundBody(action, payload, link))
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) fail("SYNC_SIZE")
  let origin: string
  try {
    origin = validateOrigin(link.origin)
  } catch {
    fail("SYNC_IDENTITY")
  }
  const url = new URL(`/api/link/${action}`, origin).toString()
  let privateKey: string
  try {
    privateKey = identity(getDatabase()).privateKey
  } catch (error) {
    fail(error instanceof Error && error.message.startsWith("SYNC_IDENTITY") ? "SYNC_IDENTITY" : "SYNC_UNAVAILABLE")
  }
  let headers: Headers
  try {
    headers = signRequest(url, link.linkId, body, privateKey)
  } catch {
    fail("SYNC_IDENTITY")
  }
  headers.set("content-type", "application/json; charset=utf-8")
  headers.set("accept", "application/json")
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const request = new Request(url, { method: "POST", headers, body, redirect: "error", signal: requestSignal })

  let response: Response
  try {
    response = await postPeer(request)
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    fail(errorCode(error) === "SYNC_UNAVAILABLE" ? "SYNC_UNAVAILABLE" : errorCode(error))
  }

  if ([502, 503, 504].includes(response.status) && !response.headers.has("signature")) {
    void response.body?.cancel().catch(() => {})
    fail("SYNC_UNAVAILABLE")
  }

  let responseBody: string
  try {
    responseBody = await boundedText(response, requestSignal)
  } catch {
    if (signal?.aborted) throw signal.reason
    fail(requestSignal.aborted ? "SYNC_TIMEOUT" : "SYNC_IDENTITY")
  }
  try {
    const nonce = verifyResponse(request, response, responseBody, link.peerKey, link.linkId)
    await persistNonce(link.linkId, nonce.nonce, nonce.expiresAt)
  } catch {
    fail("SYNC_IDENTITY")
  }

  const result = parseJson(responseBody)
  if (!response.ok) {
    const code = isRecord(result) && typeof result.error === "string" && SYNC_ERRORS.has(result.error)
      ? result.error
      : "SYNC_UNAVAILABLE"
    if (action === "revoke" && code === "SYNC_REVOKED") return { ok: true }
    fail(code)
  }

  if (action === "manifest") {
    const manifest = validateManifest(result)
    if (manifest.linkId !== link.linkId || !isRecord(payload)
      || manifest.runId !== payload.runId || manifest.cutoff !== payload.cutoff) fail("SYNC_IDENTITY")
    return manifest
  }
  if (action === "pull") {
    const page = validatePage(result)
    if (page.linkId !== link.linkId || page.originNodeId !== link.peerId || !isRecord(payload)
      || page.runId !== payload.runId || page.cutoff !== payload.cutoff
      || page.cursor !== payload.cursor || !sameDay(page.snapshot, payload.snapshot)) fail("SYNC_IDENTITY")
    return page
  }
  return checkedAck(result)
}

function validateManifestRequest(value: unknown, link: Link) {
  if (!isRecord(value)) fail("SYNC_INVALID")
  assertVersionAndLink(value, link)
  const run = validateRun(value)
  if (!Number.isSafeInteger(value.cursor) || (value.cursor as number) < 0) fail("SYNC_INVALID")
  if (value.phase !== "push" && value.phase !== "pull" && value.phase !== "done") fail("SYNC_INVALID")
  return { run, cursor: value.cursor as number, phase: value.phase as ManifestPhase }
}

function assertSameRun(link: Link, run: Run) {
  if (run.linkId !== link.linkId || run.protocolVersion !== PROTOCOL_VERSION) fail(run.protocolVersion === PROTOCOL_VERSION ? "SYNC_IDENTITY" : "SYNC_VERSION")
}

async function recordARun(link: Link, run: Run, phase: ManifestPhase) {
  return withTransaction(async () => {
    const db = getDatabase()
    const active = db.query<{ status: string; generation: number; peerId: string; peerKey: string }, string[]>(
      "SELECT status, generation, peerId, peerKey FROM sync_links WHERE linkId = ?",
    ).get(link.linkId)
    if (!active || active.status !== "active" || active.generation !== link.generation) fail("SYNC_REVOKED")
    if (active.peerId !== link.peerId || active.peerKey !== link.peerKey) fail("SYNC_IDENTITY")
    let current = db.query("SELECT linkId, generation, cutoff, pushStatus, pullStatus, error, finishedAt FROM sync_runs WHERE runId = ?").get(run.runId) as {
      linkId: string; generation: number; cutoff: string; pushStatus: string; pullStatus: string; error: string | null; finishedAt: string | null
    } | null
    if (current && (current.linkId !== link.linkId || current.generation !== link.generation || current.cutoff !== run.cutoff)) fail("SYNC_IDENTITY")
    if (current?.finishedAt !== null && current?.finishedAt !== undefined) {
      // B starts again at the manifest after a lost final acknowledgement.
      // A signed completion receipt tells B to reconcile at a fresh cutoff,
      // not to push a late correction into a run which is already closed.
      if (current.error === null && current.pushStatus === "success" && current.pullStatus === "success"
        && !db.query("SELECT 1 FROM sync_runs WHERE linkId = ? AND cutoff > ? LIMIT 1").get(link.linkId, run.cutoff)) {
        if (phase !== "done") fail("SYNC_COMPLETED")
        return true
      }
      fail("SYNC_CONFLICT")
    }

    if (!current) {
      if (phase !== "push" || run.cutoff <= link.syncFrom) fail("SYNC_CONFLICT")
      const latest = db.query<{ runId: string; cutoff: string; finishedAt: string | null }, [string, number]>(`SELECT runId, cutoff, finishedAt FROM sync_runs
        WHERE linkId = ? AND generation = ? ORDER BY startedAt DESC, runId DESC LIMIT 1`).get(link.linkId, link.generation)
      if (latest && latest.cutoff >= run.cutoff) fail("SYNC_CONFLICT")
      if (latest?.finishedAt === null) {
        db.query("UPDATE sync_runs SET pushStatus = 'failed', pullStatus = CASE WHEN pullStatus = 'success' THEN 'success' ELSE 'failed' END, error = 'SYNC_CONFLICT', finishedAt = ?, leaseUntil = NULL WHERE runId = ? AND linkId = ? AND generation = ? AND finishedAt IS NULL")
          .run(new Date().toISOString(), latest.runId, link.linkId, link.generation)
      }
      db.query(`INSERT INTO sync_runs (runId, linkId, generation, cutoff, startedAt, pushStatus, pullStatus, pushCount, pullCount, attempt)
        VALUES (?, ?, ?, ?, ?, 'pending', 'pending', 0, 0, 0)`)
        .run(run.runId, link.linkId, link.generation, run.cutoff, new Date().toISOString())
      current = { linkId: link.linkId, generation: link.generation, cutoff: run.cutoff, pushStatus: "pending", pullStatus: "pending", error: null, finishedAt: null }
    }

    const terminalError = current.error && ["SYNC_VERSION", "SYNC_REVOKED", "SYNC_IDENTITY", "SYNC_CONFLICT"].includes(current.error)
    if (terminalError) fail(current.error!)

    if (phase === "push") {
      const retry = current.pushStatus === "failed" || current.pullStatus === "failed"
      if (!retry && current.pushStatus === "success" && current.pullStatus === "pending") return false
      if (!retry && (current.pushStatus === "success" || current.pullStatus === "success")) fail("SYNC_CONFLICT")
      db.query(`UPDATE sync_runs SET pushStatus = 'pending', pullStatus = 'pending', error = NULL,
        attempt = attempt + CASE WHEN pushStatus = 'failed' OR pullStatus = 'failed' THEN 1 ELSE 0 END
        WHERE runId = ? AND linkId = ? AND generation = ?`)
        .run(run.runId, link.linkId, link.generation)
    } else if (phase === "pull") {
      if (current.pushStatus === "failed") fail(current.error === "SYNC_REVISION" ? "SYNC_REVISION" : "SYNC_CONFLICT")
      db.query("UPDATE sync_runs SET pushStatus = 'success', pullStatus = 'pending', error = NULL WHERE runId = ? AND linkId = ? AND generation = ?")
        .run(run.runId, link.linkId, link.generation)
    } else if (current.pushStatus !== "success" || current.pullStatus !== "pending") {
      fail("SYNC_CONFLICT")
    }
    return false
  })
}

async function finishARun(link: Link, run: Run) {
  await withTransaction(async () => {
    const result = getDatabase().query(`UPDATE sync_runs SET pushStatus = 'success', pullStatus = 'success', error = NULL, finishedAt = ?
      WHERE runId = ? AND linkId = ? AND generation = ? AND pushStatus = 'success' AND pullStatus = 'pending' AND finishedAt IS NULL`)
      .run(new Date().toISOString(), run.runId, link.linkId, link.generation)
    if (result.changes !== 1) fail("SYNC_CONFLICT")
  })
}

async function failARun(link: Link, run: Run, direction: "push" | "pull", code: string) {
  const terminal = ["SYNC_VERSION", "SYNC_REVOKED", "SYNC_IDENTITY", "SYNC_CONFLICT"].includes(code)
  await withTransaction(async () => {
    getDatabase().query(`UPDATE sync_runs SET ${direction}Status = 'failed', error = ?, finishedAt = ?
      WHERE runId = ? AND linkId = ? AND generation = ?`).run(code, terminal ? new Date().toISOString() : null, run.runId, link.linkId, link.generation)
  })
}

async function dispatchManifest(link: Link, value: unknown): Promise<Manifest> {
  if (!isRecord(value)) fail("SYNC_INVALID")
  const { run, cursor, phase } = validateManifestRequest(value, link)
  assertSameRun(link, run)
  if (link.role !== "A") fail("SYNC_IDENTITY")
  if (phase === "done" && value.history !== undefined) fail("SYNC_INVALID")
  const alreadyFinished = await recordARun(link, run, phase)
  try {
    if (value.history !== undefined) {
      const { acceptHistory } = await import("./lineage")
      await acceptHistory(link, value.history)
    }
    const result = await sourceManifest(link, run, cursor)
    if (phase === "done" && !alreadyFinished && result.next === null) await finishARun(link, run)
    return result
  } catch (error) {
    if (!alreadyFinished) await failARun(link, run, phase === "push" ? "push" : "pull", errorCode(error))
    throw error
  }
}

async function dispatchPush(link: Link, value: unknown) {
  const page = validatePage(value)
  assertSameRun(link, page)
  if (link.role !== "A" || page.originNodeId !== link.peerId) fail("SYNC_IDENTITY")
  try {
    await stagePage(link, page)
    return { ok: true }
  } catch (error) {
    await failARun(link, page, "push", errorCode(error))
    throw error
  }
}

async function dispatchPull(link: Link, value: unknown): Promise<Page> {
  const pull = validatePull(value)
  assertSameRun(link, pull)
  if (link.role !== "A") fail("SYNC_IDENTITY")
  try {
    return await pullPage(link, pull)
  } catch (error) {
    await failARun(link, pull, "pull", errorCode(error))
    throw error
  }
}

async function dispatch(link: Link, action: PeerAction, value: unknown) {
  if (!isRecord(value)) fail("SYNC_INVALID")
  assertVersionAndLink(value, link)
  if (action === "manifest") return dispatchManifest(link, value)
  if (action === "push") return dispatchPush(link, value)
  if (action === "pull") return dispatchPull(link, value)
  if (link.role !== "A") fail("SYNC_IDENTITY")
  const { acceptRevoke } = await import("./pairing")
  await acceptRevoke(link)
  return { ok: true }
}

/** Handle the peer endpoint selected by the route adapter. */
export async function servePeer(request: Request, action: string): Promise<Response> {
  if (request.method !== "POST") return jsonResponse({ error: "SYNC_INVALID" }, 405, { allow: "POST" })
  if (action === "pair") {
    try {
      const body = await boundedText(request, request.signal)
      const { redeemPair } = await import("./pairing")
      return await redeemPair(request, body)
    } catch (error) {
      const code = errorCode(error)
      return jsonResponse({ error: code }, statusFor(code))
    }
  }
  if (!ACTIONS.has(action)) return jsonResponse({ error: "SYNC_INVALID" }, 404)

  let bodyText: string
  let value: unknown
  try {
    bodyText = await boundedText(request, request.signal)
    value = parseJson(bodyText)
  } catch (error) {
    const code = errorCode(error)
    return jsonResponse({ error: code }, statusFor(code))
  }
  if (!isRecord(value) || typeof value.linkId !== "string" || !value.linkId) {
    return jsonResponse({ error: "SYNC_IDENTITY" }, 401)
  }

  let link: Link | undefined
  try {
    link = await findLink(value.linkId)
  } catch {
    return jsonResponse({ error: "SYNC_UNAVAILABLE" }, 503)
  }
  if (!link) return jsonResponse({ error: "SYNC_IDENTITY" }, 401)

  let auth: ReturnType<typeof verifyRequest>
  try {
    auth = verifyRequest(request, bodyText, link.peerKey, value.linkId)
    await persistNonce(link.linkId, auth.nonce, auth.expiresAt)
  } catch {
    return signedError(request, "SYNC_IDENTITY")
  }

  try {
    if (link.status !== "active") fail("SYNC_REVOKED")
    if (value.protocolVersion !== PROTOCOL_VERSION) fail("SYNC_VERSION")
    const result = await dispatch(link, action as PeerAction, value)
    return await signedResponse(request, result)
  } catch (error) {
    return signedError(request, errorCode(error))
  }
}
