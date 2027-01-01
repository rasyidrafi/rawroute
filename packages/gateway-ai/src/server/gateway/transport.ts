import {
  codexReferenceKeys as collectCodexReferenceKeys, codexResponseReferences, codexStreamReferences, convertResponseBody, convertStreamBody,
  createSseDecoder, decodePayload, filterUnrequestedChatUsage, makeClientError, parseProviderResponse,
  ProtocolConversionError, providerResponseReferenceIds as collectProviderResponseReferenceIds, responseIds, serviceTierProfile, upstreamErrorDetails,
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
import { failureDimension, retryAfterMs, routingUnavailable } from "./retry-failure"
import { bodyTiming, limitBodyRetryAfter } from "../upstream-failure"
import { gatewayDrainSignal } from "./admission"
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

function conversationReferenceId(payload: Record<string, unknown>) {
  const value = payload.conversation
  return typeof value === "string" && value.length > 0 && value.length <= PROVIDER_RESPONSE_REFERENCE_ID_LIMIT ? value : undefined
}

function providerResponseReferenceIds(payload: Record<string, unknown>) {
  const references = collectProviderResponseReferenceIds(payload)
  const conversation = conversationReferenceId(payload)
  return conversation && !references.includes(conversation) ? [...references, conversation] : references
}

function codexReferenceKeys(payload: Parameters<typeof collectCodexReferenceKeys>[0], namespace: string) {
  const references = collectCodexReferenceKeys(payload, namespace)
  const conversation = conversationReferenceId(payload)
  const key = conversation ? `response:${namespace}:${conversation}` : undefined
  return key && !references.includes(key) ? [...references, key] : references
}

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

export function hasNativeContinuationReferences(payload: Record<string, unknown>, protocol: Protocol): boolean {
  if (protocol !== "openai-responses") return false
  return providerResponseReferenceIds(payload).length > 0 || codexReferenceKeys(payload, "").length > 0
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
        try { state.lastSession = await loadSession() }
        catch { throw new CodexPreDispatchError("unavailable") }
        return state.lastSession
      },
      baseURL: resolved.upstream!.baseUrl,
      fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
        const context = init?.signal ? codexRetrySignals.get(init.signal) : undefined
        const method = init?.method?.toUpperCase()
        if (method === "POST") {
          if (init?.signal?.aborted) throw init.signal.reason ?? new Error("Aborted")
          if (gatewayDrainSignal().aborted) throw new CodexPreDispatchError("drain")
          if (!context || !context.retry.canDispatch(context.target)) {
            throw new CodexPreDispatchError("unavailable")
          }
          if (!context.retry.claimProbe(context.target)) throw new CodexPreDispatchError("probe-held")
          context.retry.dispatched(context.target)
        }
        return globalThis.fetch(input, method === "POST" ? { ...init, redirect: "manual" } : init)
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
  constructor(readonly reason: "drain" | "unavailable" | "probe-held") { super(reason) }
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
  return headers
}

function localProviderError(status: number, code: string, message: string, options: { retryAfterSeconds?: number; terminal?: boolean } = {}) {
  return Response.json({ error: { code, message } }, {
    status,
    headers: {
      ...(options.retryAfterSeconds !== undefined ? { "retry-after": String(options.retryAfterSeconds) } : {}),
      ...(options.terminal ? { "x-rawroute-combo-terminal": "1" } : {}),
    },
  })
}

function providerAdmissionFailure(admission: Extract<ProviderCredentialAdmission, { ok: false }>, terminal = false) {
  if (admission.reason === "rpm_limit") {
    return localProviderError(429, "provider_credential_rpm_limit", "Provider request limit reached. Retry after the current window expires.", {
      ...(Number.isFinite(admission.retryAfterMs) ? { retryAfterSeconds: Math.ceil(admission.retryAfterMs! / 1_000) } : {}),
      terminal,
    })
  }
  if (admission.reason === "tpm_limit") {
    return localProviderError(429, "provider_credential_tpm_limit", "Provider token limit reached. Retry after the current window expires.", {
      ...(Number.isFinite(admission.retryAfterMs) ? { retryAfterSeconds: Math.ceil(admission.retryAfterMs! / 1_000) } : {}),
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

function upstreamHeaders(request: Request, upstream: NonNullable<ResolvedGatewayModel["upstream"]>, stream: boolean, credential?: ProviderApiKey) {
  const { protocol, authType } = upstream
  // Start from provider configuration, not the incoming proxy/browser headers.
  const headers = new Headers(upstream.headers)
  if (protocol === "anthropic-messages") {
    for (const name of ["anthropic-version", "anthropic-beta"]) {
      const value = request.headers.get(name)
      if (value && !headers.has(name)) headers.set(name, value)
    }
  }
  if (!headers.has("accept")) headers.set("accept", stream ? "text/event-stream" : "application/json")
  headers.delete("x-rawroute-combo-terminal")
  headers.delete("x-rawroute-combo-member-unavailable")
  headers.delete("x-rawroute-retry-deadline")
  headers.delete("x-rawroute-no-dispatch")
  headers.set("content-type", "application/json")
  if (credential && authType === "bearer") headers.set("authorization", `Bearer ${credential.key}`)
  if (credential && authType === "x-api-key") headers.set("x-api-key", credential.key)
  if (protocol === "anthropic-messages" && !headers.has("anthropic-version")) headers.set("anthropic-version", DEFAULT_ANTHROPIC_API_VERSION)
  return headers
}

function providerTargetKey(retry: GatewayRetry, resolved: ResolvedGatewayModel, credential?: ProviderApiKey) {
  return retry.key(
    resolved.shared?.ownerWorkspaceId || currentWorkspaceId(),
    resolved.providerId || "",
    resolved.upstreamModel,
    credential?.id || "__none__",
    {
      accountId: credential?.accountId,
      endpoint: resolved.upstream?.baseUrl,
      // Failure recording and subsequent candidates compare key material across rows.
      keyFingerprint: retry.count && !resolved.upstream?.codex ? credentialFingerprint(credential) : undefined,
    },
  )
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

async function makeCodexUpstreamResponse(request: Request, resolved: ResolvedGatewayModel, credential: ProviderApiKey, prepared: PreparedProviderRequest, abort: AbortController, retry: GatewayRetry, target: string, caller?: GatewayCaller) {
  const upstream = resolved.upstream!
  const headers = upstreamHeaders(request, upstream, prepared.stream, credential)
  const signal = AbortSignal.any([request.signal, abort.signal])
  const loadSession = () => codexSession(resolved, credential)
  const { transport, sessionState, capture, cacheSession } = codexReplayTransport(request, resolved, credential, prepared, caller, loadSession)
  // Codex alone uses the client session hint; otherwise use the scoped cache session.
  const hint = request.headers.get("session-id")
  const sessionId = hint && /^[a-zA-Z0-9._:-]{1,256}$/.test(hint) ? hint : cacheSession
  if (sessionId && !headers.has("session-id")) headers.set("session-id", sessionId)
  codexRetrySignals.set(signal, { retry, target })
  const path = `/v1/responses${new URL(request.url).search}`
  const body = bodyView(prepared.body)
  const send = () => transport.request(path, { method: "POST", headers, body, signal, cache: "no-store" })
  const response = await send()
  if (response.status === 401 && sessionState?.lastSession?.refreshToken) {
    const usedAccessToken = sessionState.lastSession.accessToken
    try {
      const current = await loadSession()
      if (current.accessToken === usedAccessToken) {
        const { refreshCodexCredentialSession } = await import("../codex/login")
        await refreshCodexCredentialSession(resolved.providerId!, credential.id)
      }
    } catch {
      retry.block(target)
    }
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
type ProviderFailure = ReturnType<typeof providerFailure> & { classification: ReturnType<typeof classifyUpstreamFailure> }

function providerFailure(response: Response, body: Uint8Array, protocol: Protocol, onFailure?: FailureObserver) {
  const { payload, usage } = parseProviderResponse(body, serviceTierProfile(protocol))
  onFailure?.(response.status, usage)
  return { status: response.status, statusText: response.statusText, headers: providerResponseHeaders(response.headers), body, payload, usage }
}

function responseFromProviderFailure(failure: ProviderFailure, clientProtocol: Protocol, upstreamProtocol: Protocol, terminal = false): GatewayUpstreamResponse {
  const { payload, usage } = failure
  const responseHeadersForFailure = responseHeaders(failure.headers)
  // Protocol conversion may discard a plain-text or nested provider limit signal.
  if (failure.classification === "quota" || failure.classification === "rate-limit") {
    responseHeadersForFailure.set("x-rawroute-quota-failure", "1")
  }
  if ((failure.status === 503 || failure.status === 529) && failure.classification !== "retryable") {
    responseHeadersForFailure.delete("retry-after")
  }
  if (terminal) responseHeadersForFailure.set("x-rawroute-combo-terminal", "1")
  if (failure.status === 429 && (failure.classification === "model" || failure.classification === "cooldown")) {
    return { usage, response: routingUnavailable(responseHeadersForFailure) }
  }
  if (clientProtocol === upstreamProtocol) {
    return { usage, response: new Response(bodyView(failure.body), { status: failure.status, statusText: failure.statusText, headers: responseHeadersForFailure }) }
  }
  const headers = responseHeadersForFailure
  headers.set("content-type", "application/json")
  headers.delete("content-length")
  return { usage, response: Response.json(makeClientError(clientProtocol, upstreamErrorDetails(payload)), { status: failure.status, statusText: failure.statusText, headers }) }
}

function recordProviderFailure(
  retry: GatewayRetry,
  key: string,
  response: Response,
  body: Uint8Array,
  upstreamProtocol: Protocol,
  clientProtocol: Protocol,
  onFailure?: FailureObserver,
) {
  const base = providerFailure(response, body, upstreamProtocol, onFailure)
  const now = Date.now()
  const headerHint = retryAfterMs(base.headers, now)
  const classification = classifyUpstreamFailure(response.status, body, base.headers)
  const dimension = failureDimension(response.status, body, base.headers)
  const timing = body.byteLength <= 8_192 && headerHint === undefined ? bodyTiming(base.payload, now) : undefined
  if (timing) base.headers.set("retry-after-ms", String(timing.delayMs))
  const forecast = timing?.kind === "reset"
  const failure: ProviderFailure = { ...base, classification }
  if (retry.failed(key, response.status, base.headers, classification, dimension, { forecast })) recordLog("gateway.retry.scheduled", { reason: "upstream_failure" })
  if (clientProtocol === upstreamProtocol && failure.payload && body.byteLength <= 8_192) {
    const seconds = Number(failure.headers.get("retry-after") ?? NaN)
    if (Number.isFinite(seconds) && limitBodyRetryAfter(failure.payload, seconds)) {
      failure.body = new TextEncoder().encode(JSON.stringify(failure.payload))
      failure.headers.delete("etag")
    }
  }
  const terminal = retry.terminal
  retry.rememberFailure(responseFromProviderFailure(failure, clientProtocol, upstreamProtocol, terminal).response)
  return { failure, terminal }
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

async function proxyToCodexProvider(request: Request, resolved: ResolvedGatewayModel, converted: PreparedProviderRequest, clientProtocol: Protocol, retry: GatewayRetry, caller?: GatewayCaller, probeKey?: string, onFailure?: FailureObserver): Promise<GatewayUpstreamResponse> {
  const upstream = resolved.upstream!
  const credentials = upstream.apiKeys.filter((key) => key.enabled && key.credentialKind === "codex-oauth")
  if (!credentials.length) return { response: noDispatch(retry.previousFailure() ?? localProviderError(503, "provider_credentials_unavailable", "No enabled Codex accounts are available.")) }
  let preferred: ReturnType<typeof preferredCodexCredential>
  try { preferred = preferredCodexCredential(request, converted.payload, resolved, caller) }
  catch { return { response: continuationConflict() } }
  if (preferred) {
    const selected = credentials.find((credential) => credential.id === preferred!.credentialId)
    if (!selected && preferred.continuation) return { response: continuationUnavailable() }
    if (selected) credentials.splice(0, credentials.length, selected, ...credentials.filter((credential) => credential.id !== selected.id))
  }
  let lastFailure: ProviderFailure | undefined
  const dispatchesBefore = retry.count
  let skippedByRetry = false
  const pinned = preferred?.continuation === true
  const keys = credentials.map(credential => providerTargetKey(retry, resolved, credential))
  const orderedCredentials = orderRetryCredentials(retry, credentials, keys, probeKey)
  for (const credential of orderedCredentials) {
    if (request.signal.aborted) throw request.signal.reason
    if (gatewayDrainSignal().aborted) return { response: localProviderError(503, "gateway_draining", "Gateway is draining requests for maintenance.", { terminal: true }) }
    if (pinned && credential.id !== preferred?.credentialId) continue
    const target = providerTargetKey(retry, resolved, credential)
    if (pinned) retry.pin(target)
    if (!retry.canDispatch(target)) { skippedByRetry = true; continue }
    const abort = new AbortController()
    const dispatchesBeforeCredential = retry.count
    let response: Response
    try { response = await makeCodexUpstreamResponse(request, resolved, credential, converted, abort, retry, target, caller) }
    catch (error) {
      abort.abort()
      retry.releaseProbeClaim(target)
      if (request.signal.aborted) throw request.signal.reason
      if (error instanceof CodexPreDispatchError) {
        if (error.reason === "probe-held") {
          skippedByRetry = true
          continue
        }
        if (error.reason === "unavailable") {
          // A failed session refresh must not keep waking an otherwise ready target.
          retry.block(target)
          skippedByRetry = true
          continue
        }
        return { response: localProviderError(503, "gateway_draining", "Gateway is draining requests for maintenance.", { terminal: true }) }
      }
      if (!pinned && probeKey && target === probeKey && retry.count === dispatchesBeforeCredential) {
        probeKey = undefined
        continue
      }
      return { response: ambiguousProviderFailure() }
    }
    if (!response.ok) {
      let body: Uint8Array
      try { body = new Uint8Array(await response.arrayBuffer()) }
      catch { abort.abort(); retry.releaseProbeClaim(target); return { response: ambiguousProviderFailure() } }
      const recorded = recordProviderFailure(retry, target, response, body, upstream.protocol, clientProtocol, onFailure)
      lastFailure = recorded.failure
      if (recorded.terminal) return responseFromProviderFailure(recorded.failure, clientProtocol, upstream.protocol, true)
      // With a fallback member reserved, advance to it instead of rotating
      // credentials here. Direct/last-member requests still rotate below.
      if (retry.reserveFallback && (recorded.failure.classification === "quota" || recorded.failure.classification === "rate-limit" || recorded.failure.classification === "retryable")) {
        return responseFromProviderFailure(recorded.failure, clientProtocol, upstream.protocol)
      }
      if (pinned) return responseFromProviderFailure(recorded.failure, clientProtocol, upstream.protocol)
      continue
    }

    retry.succeeded()
    // Codex can return SSE without a media type, which Bun may expose as octet-stream.
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
    const inferredStream = converted.stream && (!mediaType || mediaType === "application/octet-stream")
    const isEventStream = mediaType === "text/event-stream" || inferredStream
    if (isEventStream && response.body) {
      const codexCapture = codexResponseCaptures.get(response)
      const [clientBody, accountingBody] = response.body.tee()
      const streamUsage = collectStreamUsage(accountingBody, serviceTierProfile(upstream.protocol), converted.chatChoiceCount)
      void streamUsage.finally(() => retry.releaseProbeClaim(target)).catch(() => undefined)
      const observedBody = codexCapture ? observeCodexResponseIds(clientBody, abort, codexCapture) : clientBody
      const outputBody = providerStreamBody(observedBody, converted, clientProtocol, abort)
      const headers = providerResponseHeaders(response.headers)
      if (converted.converter || inferredStream) headers.set("content-type", "text/event-stream; charset=utf-8")
      return { response: new Response(outputBody, { status: response.status, statusText: response.statusText, headers }), streamUsage }
    }

    let upstreamBody: Uint8Array
    try { upstreamBody = new Uint8Array(await response.arrayBuffer()) }
    catch { abort.abort(); retry.releaseProbeClaim(target); return { response: ambiguousProviderFailure() } }
    const codexCapture = codexResponseCaptures.get(response)
    const result = providerJsonResponse(upstreamBody, response, converted, upstream.protocol,
      payload => rememberCodexResponse(codexCapture, payload))
    retry.releaseProbeClaim(target)
    return result
  }
  if (retry.count === dispatchesBefore) {
    const fallback = skippedByRetry ? retry.previousFailure() || retry.cooldownFailure() : retry.cooldownFailure()
    if (fallback) return { response: noDispatch(fallback) }
    if (skippedByRetry) return { response: noDispatch(localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.")) }
  }
  return lastFailure
    ? responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol)
    : { response: localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.") }
}

async function proxyToOrdinaryProvider(request: Request, resolved: ResolvedGatewayModel, prepared: PreparedProviderRequest, clientProtocol: Protocol, caller: GatewayCaller | undefined, scheduler: ProviderCredentialScheduler, retry: GatewayRetry, probeKey?: string, onFailure?: FailureObserver): Promise<GatewayUpstreamResponse> {
  const upstream = resolved.upstream!
  if (!resolved.providerId) return { response: localProviderError(503, "provider_configuration_unavailable", "Provider configuration is temporarily unavailable.") }
  const body = bodyView(prepared.body)
  const namespaces = clientProtocol === "openai-responses" && upstream.protocol === clientProtocol
    ? museToolNamespaces(prepared.payload)
    : undefined
  const url = endpointUrl(upstream.baseUrl, upstream.protocol, new URL(request.url).search)
  const baseHeaders = upstreamHeaders(request, upstream, prepared.stream)
  const continuation = responseReferencesForOrdinaryRequest(prepared.payload, clientProtocol, resolved, caller)
  if (continuation.error) return { response: continuation.error }
  const namespace = continuation.namespace
  const usesCredentialScheduler = upstream.authType !== "none"
  const responseCaptureEnabled = namespace !== undefined && clientProtocol === "openai-responses" && upstream.protocol === "openai-responses"
  const attemptedCredentialIds = new Set<string>()
  const sessionScopeHash = caller ? sessionPromptCacheScope(request.headers, caller.workspaceId, caller.gatewayKeyId) : undefined
  const targetKey = (credential: ProviderApiKey | undefined) => providerTargetKey(retry, resolved, credential)
  let lastFailure: ProviderFailure | undefined
  const dispatchesAtEntry = retry.count
  const blockedFailure = (failure: ProviderFailure, skipped = false) => {
    const result = responseFromProviderFailure(failure, clientProtocol, upstream.protocol)
    if (skipped && retry.count === dispatchesAtEntry) noDispatch(result.response)
    return { kind: "blocked" as const, ...result }
  }
  let override = probeKey
  let skippedByRetry = false

  while (true) {
    if (request.signal.aborted) throw request.signal.reason
    if (gatewayDrainSignal().aborted) return { response: localProviderError(503, "gateway_draining", "Gateway is draining requests for maintenance.", { terminal: true }) }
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

        let continuationCredential: ProviderApiKey | undefined
        if (continuation.credential) {
          if (continuation.credential.credentialId === null) {
            if (upstream.authType !== "none") return { kind: "blocked", response: continuationUnavailable() }
          } else {
            const original = credentials.find((credential) => credential?.id === continuation.credential!.credentialId)
            if (!original || credentialFingerprint(original) !== continuation.credential.keyFingerprint) {
              return { kind: "blocked", response: continuationUnavailable() }
            }
            continuationCredential = original
          }
          retry.pin(providerTargetKey(retry, resolved, continuationCredential))
        }

        const keys: string[] = []
        for (const candidate of credentials) {
          const key = targetKey(candidate)
          keys.push(key)
          if (!retry.canDispatch(key)) {
            attemptedCredentialIds.add(candidate?.id || "__none__")
            skippedByRetry = true
          }
        }
        if (upstream.authType === "none" && attemptedCredentialIds.has("__none__")) {
          return lastFailure ? blockedFailure(lastFailure) : { kind: "blocked", response: localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.") }
        }

        let credential: ProviderApiKey | undefined
        let lease: Extract<ProviderCredentialAdmission, { ok: true }> | undefined
        if (usesCredentialScheduler) {
          const eligible = credentials.filter((value): value is ProviderApiKey => value !== undefined)
          const rotate = override !== undefined || retry.hasDispatched(keys)
          const ordered = rotate ? orderRetryCredentials(retry, eligible, keys, override) : eligible
          override = undefined
          let admission: ProviderCredentialAdmission
          do {
            const candidate = rotate ? ordered.find(item => !attemptedCredentialIds.has(item.id)) : undefined
            admission = scheduler.acquire({
              ownerWorkspaceId: resolved.shared?.ownerWorkspaceId || currentWorkspaceId(),
              providerId: resolved.providerId!,
              credentials: eligible,
              estimatedTokens: Math.max(1, Math.ceil(prepared.body.byteLength / 3)),
              ...(sessionScopeHash ? { sessionScopeHash } : {}),
              excludedCredentialIds: attemptedCredentialIds,
              ...(continuation.credential?.credentialId ? { requiredCredentialId: continuation.credential.credentialId } : candidate ? { requiredCredentialId: candidate.id } : {}),
            })
            if (admission.ok || !candidate || continuation.continuation || admission.reason === "no_eligible_credentials" || admission.reason === "required_credential_unavailable") break
            retry.scheduleAdmission(admission.reason, admission.retryAfterMs, [targetKey(candidate)])
            recordLog("gateway.retry.scheduled", { reason: admission.reason })
            attemptedCredentialIds.add(candidate.id)
          } while (ordered.some(item => !attemptedCredentialIds.has(item.id)))
          if (!admission.ok) {
            if (admission.reason !== "no_eligible_credentials" && admission.reason !== "required_credential_unavailable") {
              retry.scheduleAdmission(admission.reason, admission.retryAfterMs, credentials.filter(candidate => !attemptedCredentialIds.has(candidate?.id || "__none__")).map(candidate => targetKey(candidate)))
              recordLog("gateway.retry.scheduled", { reason: admission.reason })
            }
            if (lastFailure && !continuation.continuation) {
              return blockedFailure(lastFailure, true)
            }
            return { kind: "blocked", response: noDispatch(providerAdmissionFailure(admission)) }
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

        const key = targetKey(credential)
        if (request.signal.aborted) {
          lease?.cancelBeforeDispatch()
          return { kind: "aborted" }
        }
        if (gatewayDrainSignal().aborted) {
          lease?.cancelBeforeDispatch()
          return { kind: "blocked", response: localProviderError(503, "gateway_draining", "Gateway is draining requests for maintenance.", { terminal: true }) }
        }
        if (!retry.canDispatch(key)) {
          lease?.cancelBeforeDispatch()
          skippedByRetry = true
          return { kind: "blocked", response: retry.previousFailure() || retry.cooldownFailure() || localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.") }
        }
        if (credential) attemptedCredentialIds.add(credential.id)
        else attemptedCredentialIds.add("__none__")
        if (!retry.claimProbe(key)) {
          lease?.cancelBeforeDispatch()
          skippedByRetry = true
          return { kind: "retry" }
        }
        const abort = new AbortController()
        let pending: Promise<Response> | undefined
        try {
          const headers = new Headers(baseHeaders)
          if (credential && upstream.authType === "bearer") headers.set("authorization", `Bearer ${credential.key}`)
          if (credential && upstream.authType === "x-api-key") headers.set("x-api-key", credential.key)
          const signal = AbortSignal.any([request.signal, abort.signal])
          pending = fetch(url, { method: "POST", headers, body, signal, cache: "no-store", redirect: "manual" })
          retry.dispatched(key)
          lease?.markDispatched()
          return { kind: "dispatched", pending, signal, abort, credential, lease }
        } catch {
          if (!pending) {
            abort.abort()
            retry.releaseProbeClaim(key)
            lease?.cancelBeforeDispatch()
            if (request.signal.aborted) return { kind: "aborted" }
            if (continuation.continuation) return { kind: "blocked", response: continuationUnavailable() }
            return { kind: "retry" }
          }
          void pending.catch(() => undefined)
          abort.abort()
          lease?.release()
          retry.releaseProbeClaim(key)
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
      const zeroDispatch = retry.count === dispatchesAtEntry
      if (zeroDispatch && skippedByRetry) recordLog("gateway.retry.stopped", { reason: "no_retryable_targets" })
      let response = dispatch.response
      if (zeroDispatch) {
        const fallback = retry.previousFailure() || retry.cooldownFailure()
        if (fallback) response = fallback
        else if (skippedByRetry) response = localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.")
        if (skippedByRetry || dispatch.response.headers.get("x-rawroute-no-dispatch") === "1") noDispatch(response)
      }
      return { usage: dispatch.usage, response }
    }
    if (dispatch.kind === "aborted") throw request.signal.reason
    if (dispatch.kind === "retry") continue
    const { signal, abort, credential, lease } = dispatch
    let response: Response
    try { response = await dispatch.pending }
    catch {
      abort.abort()
      lease?.release()
      retry.releaseProbeClaim(targetKey(credential))
      if (request.signal.aborted) throw request.signal.reason
      return { response: ambiguousProviderFailure() }
    }

    if (!response.ok) {
      let responseBody: Uint8Array
      try { responseBody = new Uint8Array(await response.arrayBuffer()) }
      catch { abort.abort(); lease?.release(); retry.releaseProbeClaim(targetKey(credential)); return { response: ambiguousProviderFailure() } }
      lease?.release()
      const key = targetKey(credential)
      const recorded = recordProviderFailure(retry, key, response, responseBody, upstream.protocol, clientProtocol, onFailure)
      lastFailure = recorded.failure
      if (recorded.terminal) return responseFromProviderFailure(recorded.failure, clientProtocol, upstream.protocol, true)
      // With a fallback member reserved, advance to it instead of rotating
      // credentials here. Direct/last-member requests still rotate below.
      if (retry.reserveFallback && (recorded.failure.classification === "quota" || recorded.failure.classification === "rate-limit" || recorded.failure.classification === "retryable")) {
        return responseFromProviderFailure(recorded.failure, clientProtocol, upstream.protocol)
      }
      if (continuation.continuation) {
        return responseFromProviderFailure(recorded.failure, clientProtocol, upstream.protocol)
      }
      continue
    }

    retry.succeeded()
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
        void streamUsage.finally(() => retry.releaseProbeClaim(targetKey(credential))).catch(() => undefined)
        const outputBody = providerStreamBody(namespaces ? namespaces.stream(clientBody) : clientBody, prepared, clientProtocol, abort)
        const headers = providerResponseHeaders(response.headers)
        if (namespaces) headers.delete("etag")
        if (prepared.converter) headers.set("content-type", "text/event-stream; charset=utf-8")
        return { response: new Response(outputBody, { status: response.status, statusText: response.statusText, headers }), streamUsage }
      } catch {
        abort.abort()
        lease?.release()
        retry.releaseProbeClaim(targetKey(credential))
        return { response: ambiguousProviderFailure() }
      }
    }

    try {
      const responseBody = new Uint8Array(await response.arrayBuffer())
      const result = providerJsonResponse(responseBody, response, prepared, upstream.protocol, payload => {
        if (responseCaptureEnabled) rememberProviderResponseValue(namespace!, {
          credentialId: credential?.id || null, ...(credential ? { keyFingerprint: credentialFingerprint(credential) } : {}),
        }, payload, true)
      }, namespaces)
      retry.releaseProbeClaim(targetKey(credential))
      return result
    } catch {
      abort.abort()
      retry.releaseProbeClaim(targetKey(credential))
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
  if (!upstream) return { response: Response.json({ error: { message: "Provider configuration is unavailable." } }, { status: 503 }) }
  const activeRetry = retry ?? new GatewayRetry()
  if (upstream.codex) return proxyToCodexProvider(request, resolved, prepared, clientProtocol, activeRetry, caller, probeKey, onFailure)
  return proxyToOrdinaryProvider(request, resolved, prepared, clientProtocol, caller, scheduler, activeRetry, probeKey, onFailure)
}
