import { randomBytes } from "node:crypto"
import { getWorkspace } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import type { AuthenticatedGatewayKey } from "../../contracts/domain"
import { boundedBody } from "../realtime-body"
import { liveTranscriptionModel } from "../../contracts/catalog"
import { validTranscriptionSession } from "./live-transcription"
import { invalidLiveTools, liveToolsFailure, safeDepth, validRealtimeSession } from "./realtime-input"
import { authenticateProxyKey } from "../auth"
import { apiKeyValueHash, gatewayKeyHash, listApiKeys } from "../store"

export type RealtimePrincipal = {
  auth: AuthenticatedGatewayKey
  owner: string
  session?: Record<string, unknown>
  consume: () => boolean
}

type Secret = {
  workspaceId: string
  apiKeyId: string
  issuerHash: string
  owner: string
  session: Record<string, unknown>
  expiresAt: number
  consumed: boolean
}

const secrets = new Map<string, Secret>()
const maxSecrets = 10_000
const maxPerIssuer = 128
const secretPrefix = "ek-rr-"
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value))

function prune(now: number) {
  for (const [hash, secret] of secrets) if (secret.expiresAt <= now) secrets.delete(hash)
}

function bearer(request: Request) {
  const value = request.headers.get("authorization")
  return value?.match(/^Bearer (\S+)$/i)?.[1]
}

function ephemeral(request: Request) {
  const authorization = request.headers.get("authorization")
  if (authorization !== null) return bearer(request)
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return undefined
  const protocols = request.headers.get("sec-websocket-protocol")?.split(",").map(part => part.trim()) ?? []
  const credentials = protocols.filter(part => part.startsWith("openai-insecure-api-key."))
  if (credentials.length !== 1) return undefined
  const token = credentials[0]!.slice("openai-insecure-api-key.".length)
  return token.startsWith(secretPrefix) ? token : undefined
}

export async function issueRealtimeSecret(request: Request): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405 })
  const token = bearer(request)
  if (!token || token.startsWith(secretPrefix)) return Response.json({ error: "Unauthorized" }, { status: 401 })
  const auth = await authenticateProxyKey(request)
  if (!auth) return Response.json({ error: "Unauthorized" }, { status: 401 })
  let body: unknown
  try {
    const bytes = await boundedBody(request, 65_536)
    if (!bytes) return Response.json({ error: "Request too large" }, { status: 413 })
    body = JSON.parse(bytes.toString())
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 })
  }
  if (object(body) && safeDepth(body.session) && invalidLiveTools(body.session)) return liveToolsFailure()
  if (!object(body) || (!validRealtimeSession(body.session) && !validTranscriptionSession(body.session))) {
    return Response.json({ error: "Invalid realtime session" }, { status: 400 })
  }
  let seconds = 60
  if (body.expires_after !== undefined) {
    if (!object(body.expires_after) || body.expires_after.anchor !== "created_at" || typeof body.expires_after.seconds !== "number" || !Number.isInteger(body.expires_after.seconds) || body.expires_after.seconds < 1 || body.expires_after.seconds > 600) {
      return Response.json({ error: "Invalid expiration" }, { status: 400 })
    }
    seconds = body.expires_after.seconds
  }
  const now = Date.now()
  prune(now)
  let issued = 0
  for (const entry of secrets.values()) if (entry.workspaceId === auth.workspace.id && entry.apiKeyId === auth.apiKey.id) issued++
  if (issued >= maxPerIssuer) return Response.json({ error: "Too many unexpired realtime secrets" }, { status: 429 })
  if (secrets.size >= maxSecrets) return Response.json({ error: "Realtime secret capacity reached" }, { status: 503 })
  const value = secretPrefix + randomBytes(32).toString("base64url")
  const expiresAt = Math.floor(now / 1000) + seconds
  const session = structuredClone(body.session)
  const scoped = session.type === "transcription" ? { ...session, model: liveTranscriptionModel } : session
  secrets.set(apiKeyValueHash(value), {
    workspaceId: auth.workspace.id, apiKeyId: auth.apiKey.id, issuerHash: apiKeyValueHash(token),
    owner: `realtime:${randomBytes(32).toString("base64url")}`, session: scoped, expiresAt: expiresAt * 1000, consumed: false,
  })
  return Response.json({ value, expires_at: expiresAt, session }, { headers: { "Cache-Control": "no-store" } })
}

export async function authenticateRealtime(request: Request): Promise<RealtimePrincipal | undefined> {
  const token = ephemeral(request)
  if (!token) return undefined
  if (!token.startsWith(secretPrefix)) {
    if (!bearer(request)) return undefined
    const auth = await authenticateProxyKey(request)
    return auth ? { auth, owner: JSON.stringify([auth.workspace.id, auth.apiKey.id]), consume: () => true } : undefined
  }
  const hash = apiKeyValueHash(token)
  const entry = secrets.get(hash)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) { secrets.delete(hash); return undefined }
  const workspace = await getWorkspace(entry.workspaceId)
  if (!workspace || workspace.status !== "active") { secrets.delete(hash); return undefined }
  const apiKey = await runInWorkspace(workspace, async () => (await listApiKeys()).find(key => key.id === entry.apiKeyId && gatewayKeyHash(key) === entry.issuerHash))
  if (!apiKey || entry.expiresAt <= Date.now() || secrets.get(hash) !== entry) { secrets.delete(hash); return undefined }
  return {
    auth: { workspace, apiKey }, owner: entry.owner, session: structuredClone(entry.session),
    consume: () => {
      if (entry.consumed || entry.expiresAt <= Date.now() || secrets.get(hash) !== entry) return false
      entry.consumed = true
      return true
    },
  }
}
