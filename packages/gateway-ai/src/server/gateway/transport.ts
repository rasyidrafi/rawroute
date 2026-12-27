import {
  codexReferenceKeys, codexResponseReferences, codexStreamReferences, convertResponseBody, convertStreamBody,
  createSseDecoder, decodePayload, filterUnrequestedChatUsage, makeClientError, parseProviderResponse,
  ProtocolConversionError, providerResponseReferenceIds, responseIds, serviceTierProfile, upstreamErrorDetails,
  type PreparedProviderRequest,
} from "@zenmux/rosetta-ai/rawroute"
export { prepareProviderRequest } from "./request-transforms"
export { ProtocolConversionError, type PreparedProviderRequest } from "@zenmux/rosetta-ai/rawroute"
import { createHash } from "node:crypto"
import { createOpenAIOAuthTransport, type OpenAIOAuthSession, type OpenAIOAuthTransport } from "@openai-oauth/core"
import type { Protocol, Provider, ProviderApiKey } from "../../contracts/domain"
import { normalizeProviderBaseUrl, providerResponsesUrl } from "../../contracts/provider-capabilities"
import { withProviderCredentialRoutingSnapshot } from "../store"
import type { UsageMetrics } from "../usage-metrics"
import type { ResolvedGatewayModel } from "./model-resolution"
import { codexCacheSession, sessionPromptCacheScope } from "./prompt-cache"
import { collectStreamUsage } from "./stream-usage"
import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { providerCredentialScheduler, type ProviderCredentialAdmission, type ProviderCredentialScheduler } from "./provider-credential-scheduler"
import { classifyUpstreamFailure, GatewayRetry } from "./retry"
import { gatewayDrainSignal } from "./admission"
import { upstreamFailure } from "../upstream-failure"
import { recordLog } from "../logging"
import { museToolNamespaces } from "./muse-tool-namespaces"

const hopByHopHeaders = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
  "transfer-encoding", "upgrade", "host", "content-length", "expect", "content-encoding",
])
const DEFAULT_ANTHROPIC_API_VERSION = "2023-06-01"

const CODEX_REPLAY_CACHE_LIMIT = 256
const PROVIDER_RESPONSE_REFERENCE_LIMIT = 4_096
const PROVIDER_RESPONSE_REFERENCE_ID_LIMIT = 512
const PROVIDER_RESPONSE_REFERENCE_FRAME_LIMIT = 256 * 1_024
const PROVIDER_STREAM_LEASE_TIMEOUT_MS = 299_000
const codexReplayTransports = new Map<string, OpenAIOAuthTransport>()
const codexResponseCaptures = new WeakMap<Response, CodexReplayCapture>()
const codexTransportSessions = new WeakMap<OpenAIOAuthTransport, { lastSession?: OpenAIOAuthSession }>()
const codexRetrySignals = new WeakMap<AbortSignal, { retry: GatewayRetry; target: string }>()
const codexReplayCredentialIds = new Map<string, string>()
const providerResponseCredentialIds = new Map<string, ProviderResponseCredential | { conflict: true }>()

type GatewayCaller = { workspaceId: string; gatewayKeyId: string }
type CodexReplayCapture = { namespace: string; callerNamespace: string; sessionKey?: string; credentialId: string; transport: OpenAIOAuthTransport }
type ProviderResponseReferenceObserver = { write: (chunk: Uint8Array) => void; finish: () => void }
type ProviderResponseCredential = { credentialId: string | null; keyFingerprint?: string }

function providerResponseNamespace(resolved: ResolvedGatewayModel, caller: GatewayCaller) {
  const upstream = resolved.upstream!
  return JSON.stringify([
    caller.workspaceId,
    caller.gatewayKeyId,
    resolved.shared?.ownerWorkspaceId || currentWorkspaceId(),
    resolved.providerId,
    resolved.providerPrefix,
    upstream.baseUrl,
    upstream.protocol,
    upstream.authType,
    createHash("sha256").update(providerHeadersFingerprint(upstream.headers)).digest("hex"),
  ])
}

function providerResponseReferenceKey(namespace: string, id: string) {
  return JSON.stringify([namespace, id])
}

function credentialFingerprint(credential: ProviderApiKey | undefined) {
  return credential ? createHash("sha256").update(credential.key).digest("hex") : undefined
}

function rememberProviderResponseCredential(namespace: string, id: string, credential: ProviderResponseCredential) {
  if (!id || id.length > PROVIDER_RESPONSE_REFERENCE_ID_LIMIT) return
  const key = providerResponseReferenceKey(namespace, id)
  const existing = providerResponseCredentialIds.get(key)
  const value = existing && ("conflict" in existing || JSON.stringify(existing) !== JSON.stringify(credential))
    ? { conflict: true as const }
    : credential
  providerResponseCredentialIds.delete(key)
  providerResponseCredentialIds.set(key, value)
  while (providerResponseCredentialIds.size > PROVIDER_RESPONSE_REFERENCE_LIMIT) {
    const oldest = providerResponseCredentialIds.keys().next().value
    if (oldest === undefined) break
    providerResponseCredentialIds.delete(oldest)
  }
}

function lookupProviderResponseCredential(namespace: string, id: string) {
  if (id.length > PROVIDER_RESPONSE_REFERENCE_ID_LIMIT) return { found: false as const }
  const key = providerResponseReferenceKey(namespace, id)
  const credential = providerResponseCredentialIds.get(key)
  if (!credential) return { found: false as const }
  providerResponseCredentialIds.delete(key)
  providerResponseCredentialIds.set(key, credential)
  return "conflict" in credential
    ? { found: true as const, conflict: true as const }
    : { found: true as const, credential }
}

function rememberProviderResponseValue(namespace: string, credential: ProviderResponseCredential, value: unknown, jsonRoot = false) {
  for (const id of responseIds(value, jsonRoot, PROVIDER_RESPONSE_REFERENCE_LIMIT)) {
    rememberProviderResponseCredential(namespace, id, credential)
  }
}

function createProviderResponseReferenceObserver(namespace: string, credential: ProviderResponseCredential): ProviderResponseReferenceObserver {
  return createSseDecoder(event => {
    rememberProviderResponseValue(namespace, credential, decodePayload(event.data))
  }, PROVIDER_RESPONSE_REFERENCE_FRAME_LIMIT)
}

// The OAuth transport owns response replay state. Keep it caller/account scoped;
// without a session header, reuse is allowed only through that caller's response ID.
function rememberCodexTransport(key: string, transport: OpenAIOAuthTransport) {
  codexReplayTransports.delete(key)
  codexReplayTransports.set(key, transport)
  while (codexReplayTransports.size > CODEX_REPLAY_CACHE_LIMIT) {
    const oldest = codexReplayTransports.keys().next().value
    if (oldest === undefined) break
    codexReplayTransports.delete(oldest)
  }
}

function rememberCodexCredential(key: string, credentialId: string) {
  codexReplayCredentialIds.delete(key)
  codexReplayCredentialIds.set(key, credentialId)
  while (codexReplayCredentialIds.size > CODEX_REPLAY_CACHE_LIMIT * 2) {
    const oldest = codexReplayCredentialIds.keys().next().value
    if (oldest === undefined) break
    codexReplayCredentialIds.delete(oldest)
  }
}

function codexCallerNamespace(resolved: ResolvedGatewayModel, caller: GatewayCaller) {
  return JSON.stringify([caller.workspaceId, caller.gatewayKeyId, resolved.providerId, resolved.upstream!.baseUrl])
}

function preferredCodexCredential(request: Request, payload: Record<string, unknown>, resolved: ResolvedGatewayModel, caller: GatewayCaller | undefined) {
  if (!caller) return undefined
  const callerNamespace = codexCallerNamespace(resolved, caller)
  const session = sessionPromptCacheScope(request.headers, caller.workspaceId, caller.gatewayKeyId)
  const referenceKeys = codexReferenceKeys(payload, callerNamespace)
  const credentials = new Set(referenceKeys.map((key) => codexReplayCredentialIds.get(key)).filter((id): id is string => Boolean(id)))
  if (credentials.size > 1) throw new ProtocolConversionError("Responses continuation items belong to different Codex sessions.")
  const credentialId = [...credentials][0]
  const sessionKey = session ? `session:${callerNamespace}:${session}` : undefined
  const sessionCredentialId = sessionKey ? codexReplayCredentialIds.get(sessionKey) : undefined
  if (sessionCredentialId && credentialId && sessionCredentialId !== credentialId) throw new ProtocolConversionError("Responses continuation items belong to a different Codex session.")
  if (sessionCredentialId) return { credentialId: sessionCredentialId, continuation: referenceKeys.length > 0 }
  return credentialId ? { credentialId, continuation: referenceKeys.length > 0 } : undefined
}

function codexReplayTransport(request: Request, resolved: ResolvedGatewayModel, credential: ProviderApiKey, prepared: PreparedProviderRequest, caller: GatewayCaller | undefined, loadSession: () => Promise<OpenAIOAuthSession>) {
  const accountId = credential.accountId || credential.id
  const callerNamespace = caller ? codexCallerNamespace(resolved, caller) : ""
  const namespace = caller ? JSON.stringify([callerNamespace, accountId]) : ""
  const session = caller ? sessionPromptCacheScope(request.headers, caller.workspaceId, caller.gatewayKeyId) : undefined
  const payload = prepared.payload
  const sessionKey = session && namespace ? `session:${namespace}:${session}` : undefined
  const referenceKeys = callerNamespace ? codexReferenceKeys(payload, callerNamespace) : []
  const referenced = referenceKeys.flatMap((referenceKey) => {
    const id = referenceKey.slice(referenceKey.lastIndexOf(":") + 1)
    const type = referenceKey.startsWith("response:") ? "response" : "item"
    const key = `response:${namespace}:${id}`
    const transport = type === "response" ? codexReplayTransports.get(key) : codexReplayTransports.get(`item:${namespace}:${id}`)
    return transport ? [{ key: type === "response" ? key : `item:${namespace}:${id}`, transport }] : []
  })
  if (new Set(referenced.map((entry) => entry.transport)).size > 1) throw new ProtocolConversionError("Responses continuation items belong to different Codex sessions.")
  const sessionTransport = sessionKey ? codexReplayTransports.get(sessionKey) : undefined
  const referenceTransport = referenced[0]?.transport
  if (sessionTransport && referenceTransport && sessionTransport !== referenceTransport) throw new ProtocolConversionError("Responses continuation items belong to a different Codex session.")
  let transport = sessionTransport || referenceTransport
  if (transport) {
    const existingKey = sessionTransport && sessionKey ? sessionKey : referenced[0]?.key
    if (existingKey) {
      codexReplayTransports.delete(existingKey)
      codexReplayTransports.set(existingKey, transport)
    }
  } else {
    const state: { lastSession?: OpenAIOAuthSession } = {}
    transport = createOpenAIOAuthTransport({
      auth: async () => {
        state.lastSession = await loadSession()
        return state.lastSession
      },
      baseURL: resolved.upstream!.baseUrl,
      fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
        const context = init?.signal ? codexRetrySignals.get(init.signal) : undefined
        if (init?.method?.toUpperCase() === "POST") {
          if (gatewayDrainSignal().aborted) throw new CodexPreDispatchError("drain")
          if (context && !context.retry.canDispatch(context.target)) throw new CodexPreDispatchError("unavailable")
          if (context) context.retry.dispatched(context.target)
        }
        return globalThis.fetch(input, init?.method?.toUpperCase() === "POST" ? { ...init, redirect: "manual" } : init)
      }, { preconnect: globalThis.fetch.preconnect }),
    })
    codexTransportSessions.set(transport, state)
  }
  if (sessionKey) rememberCodexTransport(sessionKey, transport)
  return {
    transport,
    cacheSession: caller && resolved.promptCacheKey ? codexCacheSession(payload, request.headers, caller.workspaceId, caller.gatewayKeyId, prepared.codexSessionHint) : undefined,
    sessionState: codexTransportSessions.get(transport),
    capture: namespace ? { namespace, callerNamespace, sessionKey: session && callerNamespace ? `session:${callerNamespace}:${session}` : undefined, credentialId: credential.id, transport } : undefined,
  }
}

class CodexPreDispatchError extends Error {
  constructor(readonly reason: "drain" | "unavailable") { super(reason) }
}

function rememberCodexResponse(capture: CodexReplayCapture | undefined, value: unknown) {
  if (!capture) return
  const { responseId, itemIds } = codexResponseReferences(value)
  if (responseId) {
    rememberCodexTransport(`response:${capture.namespace}:${responseId}`, capture.transport)
    rememberCodexCredential(`response:${capture.callerNamespace}:${responseId}`, capture.credentialId)
  }
  for (const id of itemIds) rememberCodexItem(capture, id)
  if (capture.sessionKey) rememberCodexCredential(capture.sessionKey, capture.credentialId)
}

function rememberCodexItem(capture: CodexReplayCapture, itemId: string) {
  rememberCodexTransport(`item:${capture.namespace}:${itemId}`, capture.transport)
  rememberCodexCredential(`item:${capture.callerNamespace}:${itemId}`, capture.credentialId)
  if (capture.sessionKey) rememberCodexCredential(capture.sessionKey, capture.credentialId)
}

export function responseHeaders(source: Headers) {
  const headers = new Headers()
  for (const [name, value] of source.entries()) {
    if (!hopByHopHeaders.has(name.toLowerCase())) headers.set(name, value)
  }
  return headers
}

function providerResponseHeaders(source: Headers) {
  const headers = responseHeaders(source)
  headers.delete("x-rawroute-combo-terminal")
  headers.delete("x-rawroute-combo-member-unavailable")
  headers.delete("x-rawroute-retry-deadline")
  headers.delete("x-rawroute-no-dispatch")
  headers.delete("x-rawroute-quota-failure")
  headers.delete("x-rawroute-retryable")
  return headers
}

// Client-visible retry contract for ACP/Pi-style agents: every gateway
// failure says explicitly whether retrying can help, so clients never have
// to guess from the status code alone. Terminal failures (continuation
// gone, ambiguous outcome, conversion) are retryable=0; transient capacity
// failures are retryable=1; Retry-After is only sent when actually known.
function retryableHeader(status: number, terminal = false) {
  return !terminal && (status === 429 || status >= 500) ? "1" : "0"
}

function localProviderError(status: number, code: string, message: string, options: { retryAfterSeconds?: number; terminal?: boolean } = {}) {
  const retryable = retryableHeader(status, options.terminal)
  const retryAfterSeconds = options.retryAfterSeconds
  return Response.json({ error: { code, message, retryable: retryable === "1" } }, {
    status,
    headers: {
      "x-rawroute-retryable": retryable,
      ...(retryAfterSeconds !== undefined ? { "retry-after": String(retryAfterSeconds) } : {}),
      ...(options.terminal ? { "x-rawroute-combo-terminal": "1" } : {}),
    },
  })
}

function providerAdmissionFailure(admission: Extract<ProviderCredentialAdmission, { ok: false }>, terminal = false) {
  if (admission.reason === "rpm_limit") {
    return localProviderError(429, "provider_credential_rpm_limit", "Provider request limit reached. Retry after the current window expires.", {
      retryAfterSeconds: Math.max(1, Math.ceil((admission.retryAfterMs || 0) / 1_000)),
      terminal,
    })
  }
  if (admission.reason === "required_credential_unavailable") {
    return localProviderError(503, "provider_response_continuation_unavailable", "This Responses continuation is unavailable. Start a new response.", { terminal: true })
  }
  if (admission.reason === "no_eligible_credentials") {
    return localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.", { terminal })
  }
  return localProviderError(503, "provider_credential_concurrency_limit", "Provider capacity is temporarily unavailable.", { terminal })
}

function noDispatch(response: Response) {
  response.headers.set("x-rawroute-no-dispatch", "1")
  return response
}

function lastProviderFailure(retry: GatewayRetry | undefined, fallback: Response) {
  return noDispatch(retry?.previousFailure() || fallback)
}

function ambiguousProviderFailure() {
  return localProviderError(502, "provider_request_outcome_unknown", "The provider request did not complete. It was not retried because its outcome is unknown.", { terminal: true })
}

function continuationUnavailable() {
  return localProviderError(503, "provider_response_continuation_unavailable", "This Responses continuation is unavailable. Start a new response.", { terminal: true })
}

function continuationConflict() {
  return localProviderError(400, "provider_response_continuation_conflict", "Responses continuation items belong to different requests.", { terminal: true })
}

function endpointUrl(baseUrl: string, protocol: Protocol, search: string) {
  if (protocol === "openai-responses") return `${providerResponsesUrl(baseUrl)}${search}`
  const normalized = normalizeProviderBaseUrl(protocol, baseUrl).replace(/\/+$/, "")
  const url = new URL(normalized)
  const pathname = url.pathname.replace(/\/+$/, "")
  const suffix = protocol === "openai-chat" ? "/chat/completions" : "/messages"
  const endpoint = pathname.endsWith(suffix)
    ? pathname
    : pathname.endsWith("/v1") ? `${pathname}${suffix}` : `${pathname}/v1${suffix}`
  url.pathname = endpoint
  url.search = search
  return url.toString()
}

function upstreamHeaders(request: Request, providerHeaders: Record<string, string>, credential: ProviderApiKey | undefined, authType: "bearer" | "x-api-key" | "none", protocol: Protocol) {
  const headers = new Headers()
  for (const [name, value] of request.headers.entries()) {
    const lower = name.toLowerCase()
    if (hopByHopHeaders.has(lower) || lower === "authorization" || lower === "x-api-key" || lower.startsWith("x-rawroute-combo-")) continue
    if (lower === "x-rawroute-retry-deadline" || lower === "x-rawroute-no-dispatch" || lower === "x-rawroute-retryable") continue
    headers.set(name, value)
  }
  for (const [name, value] of Object.entries(providerHeaders)) headers.set(name, value)
  headers.delete("x-rawroute-combo-terminal")
  headers.delete("x-rawroute-combo-member-unavailable")
  headers.delete("x-rawroute-retry-deadline")
  headers.delete("x-rawroute-no-dispatch")
  headers.set("content-type", "application/json")
  headers.set("accept", request.headers.get("accept") || "application/json")
  if (credential && authType === "bearer") headers.set("authorization", `Bearer ${credential.key}`)
  if (credential && authType === "x-api-key") headers.set("x-api-key", credential.key)
  if (protocol === "anthropic-messages" && !headers.has("anthropic-version")) headers.set("anthropic-version", DEFAULT_ANTHROPIC_API_VERSION)
  return headers
}

function eligibleCredentials(resolved: ResolvedGatewayModel): Array<ProviderApiKey | undefined> {
  const upstream = resolved.upstream
  if (!upstream) return []
  if (upstream.codex) return upstream.apiKeys.filter((key) => key.enabled && key.credentialKind === "codex-oauth")
  if (upstream.authType === "none") return [undefined]
  return upstream.apiKeys.filter((key) => key.enabled && key.credentialKind !== "codex-oauth" && key.key.trim())
}

export function gatewayMemberTargetKeys(resolved: ResolvedGatewayModel, retry: GatewayRetry) {
  return eligibleCredentials(resolved).map(credential => retry.key(resolved.shared?.ownerWorkspaceId || currentWorkspaceId(), resolved.providerId || "", resolved.upstreamModel, credential?.id || "__none__"))
}

function expired(expiresAt: string | undefined) {
  if (!expiresAt) return false
  const expiry = Date.parse(expiresAt)
  return Number.isFinite(expiry) && expiry <= Date.now()
}

async function codexSession(resolved: ResolvedGatewayModel, credential: ProviderApiKey) {
  const [{ getCodexCredential, readCodexCredentialSecrets }, { refreshCodexCredentialSession }] = await Promise.all([
    import("../codex-credentials"), import("../codex/login"),
  ])
  const account = await getCodexCredential(resolved.providerId!, credential.id)
  if (!account || !account.enabled) throw new Error("Codex credential is unavailable.")
  let secrets = await readCodexCredentialSecrets(credential.id)
  if (!secrets) throw new Error("Codex credential is unavailable.")
  if (expired(secrets.expiresAt)) secrets = await refreshCodexCredentialSession(resolved.providerId!, credential.id)
  if (!account.accountId) throw new Error("Codex credential is unavailable.")
  return {
    accessToken: secrets.accessToken,
    accountId: account.accountId,
    ...(secrets.refreshToken ? { refreshToken: secrets.refreshToken } : {}),
    ...(secrets.idToken ? { idToken: secrets.idToken } : {}),
    ...(secrets.expiresAt ? { expiresAt: secrets.expiresAt } : {}),
    ...(secrets.lastRefresh ? { lastRefresh: secrets.lastRefresh } : {}),
  }
}

function observeCodexResponseIds(source: ReadableStream<Uint8Array>, abort: AbortController, capture: CodexReplayCapture) {
  const reader = source.getReader()
  const observer = createSseDecoder(event => {
    const { itemId, response } = codexStreamReferences(event)
    if (itemId) rememberCodexItem(capture, itemId)
    if (response) rememberCodexResponse(capture, response)
  })
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          observer.finish()
          controller.close()
          return
        }
        observer.write(next.value)
        controller.enqueue(next.value)
      } catch (error) {
        controller.error(error)
      }
    },
    async cancel(reason) {
      abort.abort(reason)
      await reader.cancel(reason).catch(() => undefined)
    },
  })
}

function cancelablePassthrough(source: ReadableStream<Uint8Array>, abort: AbortController) {
  const reader = source.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      } catch (error) { controller.error(error) }
    },
    async cancel(reason) {
      abort.abort(reason)
      await reader.cancel(reason).catch(() => undefined)
    },
  })
}

function providerBodyLifetime(source: ReadableStream<Uint8Array>, signal: AbortSignal, abort: AbortController, lease?: Extract<ProviderCredentialAdmission, { ok: true }>, observer?: ProviderResponseReferenceObserver) {
  const reader = source.getReader()
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: ReadableStreamDefaultController<Uint8Array>
  const finish = () => {
    reader.releaseLock()
    try { observer?.finish() }
    finally { lease?.release() }
  }
  const cleanup = () => {
    stopped = true
    if (timer) clearTimeout(timer)
    signal.removeEventListener("abort", onAbort)
  }
  const stop = (reason: unknown, errorStream: boolean) => {
    if (stopped) return
    cleanup()
    abort.abort(reason)
    // Cancelling closes the reader immediately. Don't let a provider's
    // asynchronous cleanup hold the credential lease or stream accounting.
    void reader.cancel(reason).catch(() => undefined)
    if (errorStream) controller.error(reason)
    finish()
  }
  const onAbort = () => { stop(signal.reason, true) }
  return new ReadableStream<Uint8Array>({
    start(output) {
      controller = output
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener("abort", onAbort, { once: true })
      if (lease) {
        timer = setTimeout(() => stop(new Error("Provider response stream exceeded its maximum lifetime."), true), PROVIDER_STREAM_LEASE_TIMEOUT_MS)
        timer.unref()
      }
    },
    async pull(output) {
      try {
        const next = await reader.read()
        if (stopped) return
        if (next.done) {
          cleanup()
          output.close()
          finish()
        } else {
          observer?.write(next.value)
          output.enqueue(next.value)
        }
      } catch (error) { stop(error, true) }
    },
    cancel(reason) { stop(reason, false) },
  })
}

// Reuse ordinary backing buffers; fetch bodies cannot use SharedArrayBuffer.
function bodyView(bytes: Uint8Array) {
  return bytes.buffer instanceof ArrayBuffer ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : Buffer.from(bytes)
}

async function makeCodexUpstreamResponse(request: Request, resolved: ResolvedGatewayModel, credential: ProviderApiKey, prepared: PreparedProviderRequest, abort: AbortController, caller?: GatewayCaller, retry?: GatewayRetry, target?: string) {
  const upstream = resolved.upstream!
  const headers = upstreamHeaders(request, upstream.headers, credential, upstream.authType, upstream.protocol)
  const signal = AbortSignal.any([request.signal, abort.signal])
  const loadSession = () => codexSession(resolved, credential)
  const { transport, sessionState, capture, cacheSession } = codexReplayTransport(request, resolved, credential, prepared, caller, loadSession)
  if (cacheSession && !headers.get("session-id")) headers.set("session-id", cacheSession)
  if (retry && target) codexRetrySignals.set(signal, { retry, target })
  const path = `/v1/responses${new URL(request.url).search}`
  const body = bodyView(prepared.body)
  const send = () => transport.request(path, { method: "POST", headers, body, signal, cache: "no-store" })
  let response = await send()
  if (response.status === 401 && sessionState?.lastSession?.refreshToken) {
    if (!retry) await response.body?.cancel().catch(() => undefined)
    const usedAccessToken = sessionState.lastSession.accessToken
    try {
      const current = await loadSession()
      if (current.accessToken === usedAccessToken) {
        const { refreshCodexCredentialSession } = await import("../codex/login")
        await refreshCodexCredentialSession(resolved.providerId!, credential.id)
      }
    } catch (error) { if (!retry) throw error; if (target) retry.block(target) }
    if (retry && target) return response
    response = await send()
  }
  if (capture) codexResponseCaptures.set(response, capture)
  return response
}

export interface GatewayUpstreamResponse {
  response: Response
  usage?: UsageMetrics
  streamUsage?: ReturnType<typeof collectStreamUsage>
  probe?: { key: string; memberKeys: string[]; isAdmissible?: () => boolean }
}

type FailureObserver = (status: number, usage?: UsageMetrics) => void
type ProviderFailure = ReturnType<typeof providerFailure>

function providerFailure(response: Response, body: Uint8Array, protocol: Protocol, onFailure?: FailureObserver) {
  const { payload, usage } = parseProviderResponse(body, serviceTierProfile(protocol))
  onFailure?.(response.status, usage)
  return { status: response.status, statusText: response.statusText, headers: providerResponseHeaders(response.headers), body, payload, usage }
}

function responseFromProviderFailure(failure: ProviderFailure, clientProtocol: Protocol, upstreamProtocol: Protocol, terminal = false): GatewayUpstreamResponse {
  const { payload, usage } = failure
  const responseHeadersForFailure = responseHeaders(failure.headers)
  if (classifyUpstreamFailure(failure.status, failure.body) === "quota") responseHeadersForFailure.set("x-rawroute-quota-failure", "1")
  if (terminal) responseHeadersForFailure.set("x-rawroute-combo-terminal", "1")
  responseHeadersForFailure.set("x-rawroute-retryable", retryableHeader(failure.status, terminal))
  if (clientProtocol === upstreamProtocol) {
    return { usage, response: new Response(bodyView(failure.body), { status: failure.status, statusText: failure.statusText, headers: responseHeadersForFailure }) }
  }
  const headers = responseHeadersForFailure
  headers.set("content-type", "application/json")
  headers.delete("content-length")
  return { usage, response: Response.json(makeClientError(clientProtocol, upstreamErrorDetails(payload)), { status: failure.status, statusText: failure.statusText, headers }) }
}

function responseReferencesForOrdinaryRequest(payload: Record<string, unknown>, clientProtocol: Protocol, resolved: ResolvedGatewayModel, caller: GatewayCaller | undefined) {
  const upstream = resolved.upstream
  if (!caller || clientProtocol !== "openai-responses" || upstream?.protocol !== "openai-responses") return { continuation: false as const }
  const namespace = providerResponseNamespace(resolved, caller)
  const references = providerResponseReferenceIds(payload)
  if (!references.length) return { continuation: false as const, namespace }
  const credentials = references.map((id) => lookupProviderResponseCredential(namespace, id))
  if (credentials.some((value) => !value.found)) return { continuation: true as const, error: continuationUnavailable() }
  if (credentials.some((value) => value.found && "conflict" in value)) return { continuation: true as const, error: continuationConflict() }
  const bound = credentials.map((value) => value.found && "credential" in value ? value.credential : undefined)
  if (bound.some((value) => value === undefined)) return { continuation: true as const, error: continuationUnavailable() }
  const unique = new Map(bound.map((value) => [JSON.stringify(value), value]))
  if (unique.size !== 1) return { continuation: true as const, error: continuationConflict() }
  const credential = bound[0]!
  if (credential.credentialId === null && upstream.authType !== "none"
    || credential.credentialId !== null && upstream.authType === "none") {
    return { continuation: true as const, error: continuationUnavailable() }
  }
  return { continuation: true as const, namespace, credential }
}

function providerHeadersFingerprint(headers: Record<string, string>) {
  return JSON.stringify(Object.entries(headers).sort(([left], [right]) => left.localeCompare(right)))
}

function providerHeadersMatch(current: Record<string, string>, prepared: Record<string, string>) {
  const names = Object.keys(current)
  return names.length === Object.keys(prepared).length
    && names.every(name => Object.hasOwn(prepared, name) && current[name] === prepared[name])
}

function providerConfigurationMatches(provider: Provider, resolved: ResolvedGatewayModel) {
  const upstream = resolved.upstream!
  const promptCacheKey = upstream.protocol !== "anthropic-messages" && provider.supportPromptCacheKey === true
  return provider.enabled
    && provider.prefix === resolved.providerPrefix
    && provider.baseUrl === upstream.baseUrl
    && provider.protocol === (upstream.providerProtocol ?? upstream.protocol)
    && upstream.protocol === resolved.upstreamProtocol
    && provider.authType === upstream.authType
    && (provider.prefix === "codex") === upstream.codex
    && promptCacheKey === resolved.promptCacheKey
    && providerHeadersMatch(provider.headers || {}, upstream.headers)
}

function providerStreamBody(source: ReadableStream<Uint8Array>, prepared: PreparedProviderRequest, clientProtocol: Protocol, abort: AbortController) {
  if (prepared.converter) return convertStreamBody(source, prepared.converter, clientProtocol, abort, prepared.includeChatStreamUsage, prepared.chatChoiceCount)
  if (clientProtocol === "openai-chat" && !prepared.includeChatStreamUsage) return filterUnrequestedChatUsage(source, abort)
  return cancelablePassthrough(source, abort)
}

function providerJsonResponse(body: Uint8Array, response: Response, prepared: PreparedProviderRequest, protocol: Protocol, capture?: (payload: Record<string, unknown>) => void, namespaces?: ReturnType<typeof museToolNamespaces>): GatewayUpstreamResponse {
  const headers = providerResponseHeaders(response.headers)
  const init = { status: response.status, statusText: response.statusText, headers }
  const { payload, usage } = parseProviderResponse(body, serviceTierProfile(protocol))
  if (payload) capture?.(payload)
  if (!prepared.converter) {
    if (payload && namespaces?.response(payload)) {
      headers.delete("etag")
      return { response: Response.json(payload, init), usage }
    }
    return { response: new Response(bodyView(body), init), usage }
  }
  try {
    const result = convertResponseBody(payload, prepared.converter)
    headers.set("content-type", "application/json")
    headers.delete("content-length")
    return { response: Response.json(result, init), usage }
  } catch (error) {
    const message = error instanceof Error ? error.message : "The provider response could not be converted."
    return { response: localProviderError(502, "unsupported_protocol_conversion", message, { terminal: true }), usage }
  }
}

function orderRetryCredentials(retry: GatewayRetry, credentials: ProviderApiKey[], keys: string[], probeKey?: string) {
  const byKey = new Map<string, ProviderApiKey>()
  keys.forEach((key, index) => {
    // Preserve the first match even if a snapshot contains duplicate IDs.
    if (!byKey.has(key)) byKey.set(key, credentials[index]!)
  })
  const ordered = retry.orderedTargets(keys)
  const prioritized = probeKey && byKey.has(probeKey)
    ? [...ordered.filter(key => key === probeKey), ...ordered.filter(key => key !== probeKey)]
    : ordered
  return prioritized.map(key => byKey.get(key)!)
}

async function proxyToCodexProvider(request: Request, resolved: ResolvedGatewayModel, converted: PreparedProviderRequest, clientProtocol: Protocol, caller?: GatewayCaller, retry?: GatewayRetry, probeKey?: string, onFailure?: FailureObserver): Promise<GatewayUpstreamResponse> {
  const upstream = resolved.upstream!
  const credentials = eligibleCredentials(resolved).filter((credential): credential is ProviderApiKey => credential !== undefined)
  if (!credentials.length) return { response: localProviderError(503, "provider_credentials_unavailable", "No enabled Codex accounts are available.") }
  let preferred: ReturnType<typeof preferredCodexCredential>
  try { preferred = preferredCodexCredential(request, converted.payload, resolved, caller) }
  catch { return { response: continuationConflict() } }
  if (preferred) {
    const selected = credentials.find((credential) => credential.id === preferred!.credentialId)
    if (!selected && preferred.continuation) return { response: continuationUnavailable() }
    if (selected) credentials.splice(0, credentials.length, selected, ...credentials.filter((credential) => credential.id !== selected.id))
  }
  let lastFailure: ProviderFailure | undefined
  const dispatchesBefore = retry?.count
  let skippedByRetry = false
  const pinned = preferred?.continuation === true
  const targetKey = (credential: ProviderApiKey) => retry!.key(resolved.shared?.ownerWorkspaceId || currentWorkspaceId(), resolved.providerId || "", resolved.upstreamModel, credential.id)
  const keys = retry ? credentials.map(targetKey) : []
  const orderedCredentials = retry ? orderRetryCredentials(retry, credentials, keys, probeKey) : credentials
  const memberKeys = pinned ? keys.filter((_, index) => credentials[index]!.id === preferred?.credentialId) : keys
  for (const [index, credential] of orderedCredentials.entries()) {
    if (request.signal.aborted) throw request.signal.reason
    if (retry && gatewayDrainSignal().aborted) return { response: localProviderError(503, "gateway_draining", "Gateway is draining requests for maintenance.", { terminal: true }) }
    if (pinned && credential.id !== preferred?.credentialId) continue
    const target = retry?.key(resolved.shared?.ownerWorkspaceId || currentWorkspaceId(), resolved.providerId || "", resolved.upstreamModel, credential.id)
    if (pinned && retry && target) retry.pin(target)
    if (retry && target && !retry.canDispatch(target)) { skippedByRetry = true; continue }
    const abort = new AbortController()
    const dispatchesBeforeCredential = retry?.count
    let response: Response
    try { response = await makeCodexUpstreamResponse(request, resolved, credential, converted, abort, caller, retry, target) }
    catch (error) {
      abort.abort()
      if (request.signal.aborted) throw request.signal.reason
      if (error instanceof CodexPreDispatchError) {
        if (error.reason === "unavailable") { skippedByRetry = true; continue }
        return { response: localProviderError(503, "gateway_draining", "Gateway is draining requests for maintenance.", { terminal: true }) }
      }
      if (!pinned && probeKey && retry && target === probeKey && retry.count === dispatchesBeforeCredential) {
        probeKey = undefined
        continue
      }
      if (error instanceof Error && error.message === "No enabled Codex credentials are available.") {
        if (lastFailure) {
          const result = responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol)
          noDispatch(result.response)
          return result
        }
        return { response: localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.") }
      }
      return { response: ambiguousProviderFailure() }
    }
    if (!response.ok) {
      let body: Uint8Array
      try { body = new Uint8Array(await response.arrayBuffer()) }
      catch { abort.abort(); return { response: ambiguousProviderFailure() } }
      const failure = providerFailure(response, body, upstream.protocol, onFailure)
      lastFailure = failure
      if (retry && target) {
        const details = await upstreamFailure(new Response(bodyView(body), { headers: failure.headers }))
        if (details.retrySeconds && !failure.headers.has("retry-after")) failure.headers.set("retry-after", String(details.retrySeconds))
        if (retry.failed(target, response.status, failure.headers, classifyUpstreamFailure(response.status, body))) recordLog("gateway.retry.scheduled", { reason: "upstream_failure" })
        retry.rememberFailure(responseFromProviderFailure(failure, clientProtocol, upstream.protocol).response)
        if (retry.preferredProbe(memberKeys) === target) return { ...responseFromProviderFailure(failure, clientProtocol, upstream.protocol), probe: { key: target, memberKeys } }
      }
      if (!pinned && index < orderedCredentials.length - 1) continue
      return responseFromProviderFailure(failure, clientProtocol, upstream.protocol, pinned && !retry)
    }

    // Codex can return SSE without a media type, which Bun may expose as octet-stream.
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
    const inferredStream = converted.stream && (!mediaType || mediaType === "application/octet-stream")
    const isEventStream = mediaType === "text/event-stream" || inferredStream
    if (isEventStream && response.body) {
      const codexCapture = codexResponseCaptures.get(response)
      const [clientBody, accountingBody] = response.body.tee()
      const streamUsage = collectStreamUsage(accountingBody, serviceTierProfile(upstream.protocol), converted.chatChoiceCount)
      const observedBody = codexCapture ? observeCodexResponseIds(clientBody, abort, codexCapture) : clientBody
      const outputBody = providerStreamBody(observedBody, converted, clientProtocol, abort)
      const headers = providerResponseHeaders(response.headers)
      if (converted.converter || inferredStream) headers.set("content-type", "text/event-stream; charset=utf-8")
      return { response: new Response(outputBody, { status: response.status, statusText: response.statusText, headers }), streamUsage }
    }

    let upstreamBody: Uint8Array
    try { upstreamBody = new Uint8Array(await response.arrayBuffer()) }
    catch { abort.abort(); return { response: ambiguousProviderFailure() } }
    const codexCapture = codexResponseCaptures.get(response)
    return providerJsonResponse(upstreamBody, response, converted, upstream.protocol,
      payload => rememberCodexResponse(codexCapture, payload))
  }
  if (skippedByRetry && retry && retry.count === dispatchesBefore) {
    return { response: noDispatch(retry.previousFailure() || localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.")) }
  }
  return lastFailure
    ? responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol)
    : { response: localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.") }
}

async function proxyToOrdinaryProvider(request: Request, resolved: ResolvedGatewayModel, prepared: PreparedProviderRequest, clientProtocol: Protocol, caller: GatewayCaller | undefined, scheduler: ProviderCredentialScheduler, retry?: GatewayRetry, probeKey?: string, onFailure?: FailureObserver): Promise<GatewayUpstreamResponse> {
  const upstream = resolved.upstream!
  if (!resolved.providerId) return { response: localProviderError(503, "provider_configuration_unavailable", "Provider configuration is temporarily unavailable.") }
  const body = bodyView(prepared.body)
  const namespaces = clientProtocol === "openai-responses" && upstream.protocol === clientProtocol
    ? museToolNamespaces(prepared.payload)
    : undefined
  const url = endpointUrl(upstream.baseUrl, upstream.protocol, new URL(request.url).search)
  const baseHeaders = upstreamHeaders(request, upstream.headers, undefined, upstream.authType, upstream.protocol)
  const continuation = responseReferencesForOrdinaryRequest(prepared.payload, clientProtocol, resolved, caller)
  if (continuation.error) return { response: continuation.error }
  const namespace = continuation.namespace
  const usesCredentialScheduler = upstream.authType !== "none"
  const responseCaptureEnabled = namespace !== undefined && clientProtocol === "openai-responses" && upstream.protocol === "openai-responses"
  const attemptedCredentialIds = new Set<string>()
  const sessionScopeHash = caller ? sessionPromptCacheScope(request.headers, caller.workspaceId, caller.gatewayKeyId) : undefined
  const targetKey = (credential: ProviderApiKey | undefined) => retry?.key(resolved.shared?.ownerWorkspaceId || currentWorkspaceId(), resolved.providerId!, resolved.upstreamModel, credential?.id || "__none__")
  let lastFailure: ProviderFailure | undefined
  const blockedFailure = (failure: ProviderFailure, skipped = false) => {
    const result = responseFromProviderFailure(failure, clientProtocol, upstream.protocol)
    if (skipped) noDispatch(result.response)
    return { kind: "blocked" as const, ...result }
  }
  let override = probeKey
  const dispatchesAtEntry = retry?.count
  let skippedByRetry = false
  let skippedFailure: Response | undefined
  let memberKeys: string[] = []

  while (true) {
    if (request.signal.aborted) throw request.signal.reason
    if (retry && gatewayDrainSignal().aborted) return { response: localProviderError(503, "gateway_draining", "Gateway is draining requests for maintenance.", { terminal: true }) }
    type DispatchResult =
      | { kind: "dispatched"; pending: Promise<Response>; signal: AbortSignal; abort: AbortController; credential?: ProviderApiKey; lease?: Extract<ProviderCredentialAdmission, { ok: true }> }
      | { kind: "retry" }
      | { kind: "aborted" }
      | { kind: "blocked"; response: Response; usage?: UsageMetrics }
    let dispatch: DispatchResult
    try {
      dispatch = await withProviderCredentialRoutingSnapshot(resolved.providerId, (snapshot): DispatchResult => {
        if (!snapshot.provider || !providerConfigurationMatches(snapshot.provider, resolved)) {
          if (lastFailure) return blockedFailure(lastFailure)
          return {
            kind: "blocked",
            response: localProviderError(
              503,
              continuation.continuation ? "provider_response_continuation_unavailable" : "provider_configuration_changed",
              continuation.continuation ? "This Responses continuation is unavailable. Start a new response." : "Provider settings changed during request preparation. Retry the request.",
              { terminal: continuation.continuation },
            ),
          }
        }

        const credentials: Array<ProviderApiKey | undefined> = upstream.authType === "none"
          ? [undefined]
          : snapshot.apiKeys.filter((key) => key.enabled && key.credentialKind !== "codex-oauth" && key.key.trim())
        if (!credentials.length) {
          if (continuation.continuation) return { kind: "blocked", response: continuationUnavailable() }
          if (lastFailure) return blockedFailure(lastFailure)
          return { kind: "blocked", response: localProviderError(503, "provider_credentials_unavailable", "No enabled provider credentials are available.") }
        }
        if (upstream.authType === "none" && attemptedCredentialIds.has("__none__")) {
          return lastFailure ? blockedFailure(lastFailure) : { kind: "blocked", response: localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.") }
        }

        if (continuation.credential) {
          if (continuation.credential.credentialId === null) {
            if (upstream.authType !== "none") return { kind: "blocked", response: continuationUnavailable() }
          } else {
            const original = credentials.find((credential) => credential?.id === continuation.credential!.credentialId)
            if (!original || credentialFingerprint(original) !== continuation.credential.keyFingerprint) {
              return { kind: "blocked", response: continuationUnavailable() }
            }
          }
          if (retry) retry.pin(retry.key(resolved.shared?.ownerWorkspaceId || currentWorkspaceId(), resolved.providerId!, resolved.upstreamModel, continuation.credential.credentialId || "__none__"))
        }

        const keys: string[] = []
        if (retry) for (const candidate of credentials) {
          const key = targetKey(candidate)!
          keys.push(key)
          if (!retry.canDispatch(key)) {
            attemptedCredentialIds.add(candidate?.id || "__none__")
            skippedByRetry = true
            if (!skippedFailure && retry.previousFailure()) skippedFailure = retry.previousFailure()
          }
        }
        memberKeys = continuation.credential ? keys.filter((_, index) => (credentials[index]?.id || null) === continuation.credential!.credentialId) : keys
        if (upstream.authType === "none" && attemptedCredentialIds.has("__none__")) {
          return lastFailure ? blockedFailure(lastFailure) : { kind: "blocked", response: localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.") }
        }

        let credential: ProviderApiKey | undefined
        let lease: Extract<ProviderCredentialAdmission, { ok: true }> | undefined
        if (usesCredentialScheduler) {
          const eligible = credentials.filter((value): value is ProviderApiKey => value !== undefined)
          const rotate = retry && (override !== undefined || retry.hasDispatched(keys))
          const ordered = rotate && retry ? orderRetryCredentials(retry, eligible, keys, override) : eligible
          override = undefined
          let admission: ProviderCredentialAdmission
          do {
            const candidate = rotate ? ordered.find(item => !attemptedCredentialIds.has(item.id)) : undefined
            admission = scheduler.acquire({
              ownerWorkspaceId: resolved.shared?.ownerWorkspaceId || currentWorkspaceId(),
              providerId: resolved.providerId!,
              credentials: eligible,
              ...(sessionScopeHash ? { sessionScopeHash } : {}),
              excludedCredentialIds: attemptedCredentialIds,
              ...(continuation.credential?.credentialId ? { requiredCredentialId: continuation.credential.credentialId } : candidate ? { requiredCredentialId: candidate.id } : {}),
            })
            if (admission.ok || !candidate || continuation.continuation || admission.reason === "no_eligible_credentials" || admission.reason === "required_credential_unavailable") break
            retry!.scheduleAdmission(admission.reason, admission.retryAfterMs, [targetKey(candidate)!])
            recordLog("gateway.retry.scheduled", { reason: admission.reason })
            attemptedCredentialIds.add(candidate.id)
          } while (ordered.some(item => !attemptedCredentialIds.has(item.id)))
          if (!admission.ok) {
            if (retry && admission.reason !== "no_eligible_credentials" && admission.reason !== "required_credential_unavailable") {
              retry.scheduleAdmission(admission.reason, admission.retryAfterMs, credentials.filter(candidate => !attemptedCredentialIds.has(candidate?.id || "__none__")).map(candidate => targetKey(candidate)!))
              recordLog("gateway.retry.scheduled", { reason: admission.reason })
            }
            const hasAlternative = retry && credentials.some((candidate) => {
              const key = targetKey(candidate)!
              return !attemptedCredentialIds.has(candidate?.id || "__none__") && retry.canDispatch(key)
            })
            if (lastFailure && !continuation.continuation) {
              return blockedFailure(lastFailure, true)
            }
            if (hasAlternative && !continuation.continuation && admission.reason !== "no_eligible_credentials" && admission.reason !== "required_credential_unavailable") {
              return { kind: "blocked", response: noDispatch(providerAdmissionFailure(admission)) }
            }
            return { kind: "blocked", response: noDispatch(providerAdmissionFailure(admission, continuation.continuation && !retry)) }
          }
          lease = admission
          credential = admission.credential
        } else {
          credential = credentials.find((candidate) => candidate === undefined
            ? !attemptedCredentialIds.has("__none__")
            : !attemptedCredentialIds.has(candidate.id))
          if (!credential && upstream.authType !== "none") {
            return lastFailure ? blockedFailure(lastFailure) : { kind: "blocked", response: localProviderError(503, "provider_credentials_unavailable", "No enabled provider credentials are available.") }
          }
        }

        if (credential) {
          const resolvedCredential = upstream.apiKeys.find((candidate) => candidate.id === credential!.id)
          if (!resolvedCredential || credentialFingerprint(resolvedCredential) !== credentialFingerprint(credential)) {
            lease?.cancelBeforeDispatch()
            if (continuation.continuation) return { kind: "blocked", response: continuationUnavailable() }
            if (lastFailure) return blockedFailure(lastFailure)
            return { kind: "blocked", response: localProviderError(503, "provider_configuration_changed", "Provider credentials changed during request preparation. Retry the request.") }
          }
        }

        if (request.signal.aborted || (retry && gatewayDrainSignal().aborted) || (retry && retry.count >= 24)) {
          lease?.cancelBeforeDispatch()
          if (!request.signal.aborted && retry && retry.count >= 24) return { kind: "blocked", response: noDispatch(lastProviderFailure(retry, localProviderError(503, "retry_dispatch_limit", "The retry dispatch limit was reached."))) }
          if (!request.signal.aborted) return { kind: "blocked", response: localProviderError(503, "gateway_draining", "Gateway is draining requests for maintenance.", { terminal: true }) }
          return { kind: "aborted" }
        }
        if (credential) attemptedCredentialIds.add(credential.id)
        else attemptedCredentialIds.add("__none__")
        const abort = new AbortController()
        let dispatched = false
        try {
          const headers = new Headers(baseHeaders)
          if (credential && upstream.authType === "bearer") headers.set("authorization", `Bearer ${credential.key}`)
          if (credential && upstream.authType === "x-api-key") headers.set("x-api-key", credential.key)
          const signal = AbortSignal.any([request.signal, abort.signal])
          const pending = fetch(url, { method: "POST", headers, body, signal, cache: "no-store", redirect: "manual" })
          const key = targetKey(credential)
          if (retry && key) retry.dispatched(key)
          lease?.markDispatched()
          dispatched = true
          return { kind: "dispatched", pending, signal, abort, credential, lease }
        } catch {
          abort.abort()
          if (!dispatched) {
            lease?.cancelBeforeDispatch()
            if (request.signal.aborted) return { kind: "aborted" }
            if (continuation.continuation) return { kind: "blocked", response: continuationUnavailable() }
            return { kind: "retry" }
          }
          lease?.release()
          return { kind: "blocked", response: ambiguousProviderFailure() }
        }
      })
    } catch {
      if (lastFailure && !continuation.continuation) {
        const { response, usage } = blockedFailure(lastFailure, true)
        return { response, usage }
      }
      return { response: localProviderError(503, "provider_configuration_unavailable", "Provider configuration is temporarily unavailable.", { terminal: continuation.continuation }) }
    }
    if (dispatch.kind === "blocked") {
      if (retry && retry.count === dispatchesAtEntry && skippedByRetry) recordLog("gateway.retry.stopped", { reason: "no_retryable_targets" })
      const response = retry && retry.count === dispatchesAtEntry ? skippedFailure || retry.previousFailure() || dispatch.response : dispatch.response
      return { usage: dispatch.usage, response: retry && retry.count === dispatchesAtEntry && (skippedByRetry || dispatch.response.headers.get("x-rawroute-no-dispatch") === "1") ? noDispatch(response) : response }
    }
    if (dispatch.kind === "aborted") throw request.signal.reason
    if (dispatch.kind === "retry") continue
    const { signal, abort, credential, lease } = dispatch
    let response: Response
    try { response = await dispatch.pending }
    catch {
      abort.abort()
      lease?.release()
      if (request.signal.aborted) throw request.signal.reason
      return { response: ambiguousProviderFailure() }
    }

    if (!response.ok) {
      let responseBody: Uint8Array
      try { responseBody = new Uint8Array(await response.arrayBuffer()) }
      catch { abort.abort(); lease?.release(); return { response: ambiguousProviderFailure() } }
      lease?.release()
      const failure = providerFailure(response, responseBody, upstream.protocol, onFailure)
      lastFailure = failure
      const key = targetKey(credential)
      if (retry && key) {
        const details = await upstreamFailure(new Response(bodyView(responseBody), { headers: failure.headers }))
        if (details.retrySeconds && !failure.headers.has("retry-after")) failure.headers.set("retry-after", String(details.retrySeconds))
        if (retry.failed(key, response.status, failure.headers, classifyUpstreamFailure(response.status, responseBody))) recordLog("gateway.retry.scheduled", { reason: "upstream_failure" })
        retry.rememberFailure(responseFromProviderFailure(failure, clientProtocol, upstream.protocol).response)
        if (retry.preferredProbe(memberKeys) === key) return {
          ...responseFromProviderFailure(failure, clientProtocol, upstream.protocol),
          probe: { key, memberKeys, ...(credential ? { isAdmissible: () => scheduler.isAdmissible({ ownerWorkspaceId: resolved.shared?.ownerWorkspaceId || currentWorkspaceId(), providerId: resolved.providerId!, credential }) } : {}) },
        }
      }
      if (continuation.continuation) {
        return responseFromProviderFailure(failure, clientProtocol, upstream.protocol, continuation.continuation && !retry)
      }
      continue
    }

    const isEventStream = response.headers.get("content-type")?.toLowerCase().includes("text/event-stream") === true
    if (isEventStream && response.body) {
      try {
        const referenceCredential: ProviderResponseCredential = {
          credentialId: credential?.id || null,
          ...(credential ? { keyFingerprint: credentialFingerprint(credential) } : {}),
        }
        const observer = responseCaptureEnabled
          ? createProviderResponseReferenceObserver(namespace!, referenceCredential)
          : undefined
        const lifetimeBody = providerBodyLifetime(response.body, signal, abort, lease, observer)
        const [clientBody, accountingBody] = lifetimeBody.tee()
        const streamUsage = collectStreamUsage(accountingBody, serviceTierProfile(upstream.protocol), prepared.chatChoiceCount)
        const outputBody = providerStreamBody(namespaces ? namespaces.stream(clientBody) : clientBody, prepared, clientProtocol, abort)
        const headers = providerResponseHeaders(response.headers)
        if (namespaces) headers.delete("etag")
        if (prepared.converter) headers.set("content-type", "text/event-stream; charset=utf-8")
        return { response: new Response(outputBody, { status: response.status, statusText: response.statusText, headers }), streamUsage }
      } catch {
        abort.abort()
        lease?.release()
        return { response: ambiguousProviderFailure() }
      }
    }

    try {
      const responseBody = new Uint8Array(await response.arrayBuffer())
      return providerJsonResponse(responseBody, response, prepared, upstream.protocol, payload => {
        if (responseCaptureEnabled) rememberProviderResponseValue(namespace!, {
          credentialId: credential?.id || null, ...(credential ? { keyFingerprint: credentialFingerprint(credential) } : {}),
        }, payload, true)
      }, namespaces)
    } catch {
      abort.abort()
      return { response: ambiguousProviderFailure() }
    } finally {
      lease?.release()
    }
  }
}

/** Execute one provider request using fresh credentials and provider-owned admission. */
export async function proxyToProvider(
  request: Request,
  resolved: ResolvedGatewayModel,
  prepared: PreparedProviderRequest,
  clientProtocol: Protocol,
  caller?: GatewayCaller,
  scheduler: ProviderCredentialScheduler = providerCredentialScheduler,
  retry?: GatewayRetry,
  probeKey?: string,
  onFailure?: FailureObserver,
): Promise<GatewayUpstreamResponse> {
  const upstream = resolved.upstream
  if (!upstream) return { response: localProviderError(503, "provider_configuration_unavailable", "Provider configuration is temporarily unavailable.") }
  if (upstream.codex) return proxyToCodexProvider(request, resolved, prepared, clientProtocol, caller, retry, probeKey, onFailure)
  return proxyToOrdinaryProvider(request, resolved, prepared, clientProtocol, caller, scheduler, retry, probeKey, onFailure)
}
