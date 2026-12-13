import {
  ChatCompletionToMessagesConverter,
  ChatCompletionToResponsesConverter,
  MessagesToChatCompletionConverter,
  MessagesToResponsesConverter,
  ResponsesToChatCompletionConverter,
  ResponsesToMessagesConverter,
} from "@zenmux/rosetta-ai"
import { createHash } from "node:crypto"
import { createOpenAIOAuthTransport, type OpenAIOAuthSession, type OpenAIOAuthTransport } from "@openai-oauth/core"
import type { Protocol, Provider, ProviderApiKey } from "../../contracts/domain"
import { applyServiceTierOverride } from "../../contracts/service-tier"
import { mergeComboCustomPayload, applyReasoningOverride, stripReasoningFields, stripServiceTierFields } from "../../contracts/combo-reasoning"
import { normalizeProviderBaseUrl, providerResponsesUrl } from "../../contracts/provider-capabilities"
import { normalizeModelCompatibility } from "../compatibility/normalize"
import { normalizeResponsesRequest } from "../request-normalization"
import { withProviderCredentialRoutingSnapshot } from "../store"
import { extractUsageMetrics, type UsageMetrics } from "../usage-metrics"
import type { ResolvedGatewayModel } from "./model-resolution"
import { codexCacheSession, sessionPromptCacheScope } from "./prompt-cache"
import { collectStreamUsage, isTerminalStreamEvent } from "./stream-usage"
import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { providerCredentialScheduler, type ProviderCredentialAdmission, type ProviderCredentialScheduler } from "./provider-credential-scheduler"
import { classifyUpstreamFailure, GatewayRetry } from "./retry"
import { gatewayDrainSignal } from "./admission"
import { upstreamFailure } from "../upstream-failure"
import { recordLog } from "../logging"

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
  if (!providerResponseCredentialIds.has(key)) return { found: false as const }
  const credential = providerResponseCredentialIds.get(key)!
  providerResponseCredentialIds.delete(key)
  providerResponseCredentialIds.set(key, credential)
  return "conflict" in credential
    ? { found: true as const, conflict: true as const }
    : { found: true as const, credential }
}

function providerResponseReferenceIds(payload: Record<string, unknown>) {
  const ids = [
    ...(typeof payload.previous_response_id === "string" ? [payload.previous_response_id] : []),
    ...responseReferences(payload.input),
  ]
  return [...new Set(ids)]
}

function rememberProviderResponseValue(namespace: string, credential: ProviderResponseCredential, value: unknown, jsonRoot = false) {
  const record = objectValue(value)
  if (!record) return
  const response = objectValue(record.response) || record
  const responseId = response.id
  const isResponseEvent = typeof record.type === "string" && record.type.startsWith("response.")
  if (typeof responseId === "string" && responseId && (jsonRoot || Object.hasOwn(record, "response") || isResponseEvent)) {
    rememberProviderResponseCredential(namespace, responseId, credential)
  }
  if (Array.isArray(response.output)) for (const entry of response.output.slice(0, PROVIDER_RESPONSE_REFERENCE_LIMIT)) {
    const item = objectValue(entry)
    if (typeof item?.id === "string" && item.id) rememberProviderResponseCredential(namespace, item.id, credential)
  }
  const item = objectValue(record.item)
  if (typeof item?.id === "string" && item.id) rememberProviderResponseCredential(namespace, item.id, credential)
  for (const field of [record.item_id, record.response_id]) {
    if (typeof field === "string" && field) rememberProviderResponseCredential(namespace, field, credential)
  }
}

function createProviderResponseReferenceObserver(namespace: string, credential: ProviderResponseCredential): ProviderResponseReferenceObserver {
  const decoder = new TextDecoder()
  let buffer = ""
  const observe = (event: ParsedSseEvent) => {
    if (event.data.trim() === "[DONE]") return
    try { rememberProviderResponseValue(namespace, credential, JSON.parse(event.data)) } catch {}
  }
  return {
    write(chunk) {
      buffer = drainSseFrames(buffer + decoder.decode(chunk, { stream: true }), observe)
      if (buffer.length > PROVIDER_RESPONSE_REFERENCE_FRAME_LIMIT) buffer = ""
    },
    finish() {
      buffer += decoder.decode()
      if (buffer && buffer.length <= PROVIDER_RESPONSE_REFERENCE_FRAME_LIMIT) drainSseFrames(`${buffer}\n\n`, observe)
      buffer = ""
    },
  }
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

function responseReferences(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(responseReferences)
  const record = objectValue(value)
  if (!record) return []
  const own = record.type === "item_reference" && typeof record.id === "string" ? [record.id] : []
  return [...own, ...Object.values(record).flatMap(responseReferences)]
}

function codexReplayReferenceKeys(payload: Record<string, unknown>, namespace: string) {
  return [
    ...(typeof payload.previous_response_id === "string" ? [`response:${namespace}:${payload.previous_response_id}`] : []),
    ...responseReferences(payload.input).map((id) => `item:${namespace}:${id}`),
  ]
}

function preferredCodexCredential(request: Request, body: Uint8Array, resolved: ResolvedGatewayModel, caller: GatewayCaller | undefined) {
  if (!caller) return undefined
  const callerNamespace = codexCallerNamespace(resolved, caller)
  const session = sessionPromptCacheScope(request.headers, caller.workspaceId, caller.gatewayKeyId)
  let payload: Record<string, unknown> | undefined
  try { payload = objectValue(JSON.parse(new TextDecoder().decode(body))) } catch {}
  if (!payload) return undefined
  const referenceKeys = codexReplayReferenceKeys(payload, callerNamespace)
  const credentials = new Set(referenceKeys.map((key) => codexReplayCredentialIds.get(key)).filter((id): id is string => Boolean(id)))
  if (credentials.size > 1) throw new ProtocolConversionError("Responses continuation items belong to different Codex sessions.")
  const credentialId = [...credentials][0]
  const sessionKey = session ? `session:${callerNamespace}:${session}` : undefined
  const sessionCredentialId = sessionKey ? codexReplayCredentialIds.get(sessionKey) : undefined
  if (sessionCredentialId && credentialId && sessionCredentialId !== credentialId) throw new ProtocolConversionError("Responses continuation items belong to a different Codex session.")
  if (sessionCredentialId) return { credentialId: sessionCredentialId, continuation: referenceKeys.length > 0 }
  return credentialId ? { credentialId, continuation: referenceKeys.length > 0 } : undefined
}

function codexReplayTransport(request: Request, resolved: ResolvedGatewayModel, credential: ProviderApiKey, body: Uint8Array, caller: GatewayCaller | undefined, loadSession: () => Promise<OpenAIOAuthSession>) {
  const accountId = credential.accountId || credential.id
  const callerNamespace = caller ? codexCallerNamespace(resolved, caller) : ""
  const namespace = caller ? JSON.stringify([callerNamespace, accountId]) : ""
  const session = caller ? sessionPromptCacheScope(request.headers, caller.workspaceId, caller.gatewayKeyId) : undefined
  let payload: Record<string, unknown> | undefined
  try {
    payload = objectValue(JSON.parse(new TextDecoder().decode(body)))
  } catch {}
  const sessionKey = session && namespace ? `session:${namespace}:${session}` : undefined
  const referenceKeys = payload && callerNamespace ? codexReplayReferenceKeys(payload, callerNamespace) : []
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
    cacheSession: caller && payload ? codexCacheSession(payload, request.headers, caller.workspaceId, caller.gatewayKeyId) : undefined,
    sessionState: codexTransportSessions.get(transport),
    capture: namespace ? { namespace, callerNamespace, sessionKey: session && callerNamespace ? `session:${callerNamespace}:${session}` : undefined, credentialId: credential.id, transport } : undefined,
  }
}

class CodexPreDispatchError extends Error {
  constructor(readonly reason: "drain" | "unavailable") { super(reason) }
}

function rememberCodexResponse(capture: CodexReplayCapture | undefined, value: unknown) {
  if (!capture) return
  const response = objectValue(objectValue(value)?.response) || objectValue(value)
  const responseId = response?.id
  if (typeof responseId === "string" && responseId) {
    rememberCodexTransport(`response:${capture.namespace}:${responseId}`, capture.transport)
    rememberCodexCredential(`response:${capture.callerNamespace}:${responseId}`, capture.credentialId)
  }
  if (Array.isArray(response?.output)) for (const output of response.output) {
    const item = objectValue(output)
    if (typeof item?.id !== "string" || !item.id) continue
    rememberCodexItem(capture, item.id)
  }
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

export class ProtocolConversionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ProtocolConversionError"
  }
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

type RosettaRoundTrip = {
  convertRequest(value: Record<string, unknown>): unknown
  convertResponse(value: Record<string, unknown>): unknown
  convertStreamEvent?(value: Record<string, unknown>): unknown
  convertStreamChunk?(value: Record<string, unknown>): unknown
  flushTerminalEvents?(): unknown
  finalizeStream?(): unknown
}

function createConverter(client: Protocol, upstream: Protocol): RosettaRoundTrip | undefined {
  if (client === upstream) return undefined
  if (client === "openai-chat" && upstream === "anthropic-messages") return new ChatCompletionToMessagesConverter() as unknown as RosettaRoundTrip
  if (client === "openai-chat" && upstream === "openai-responses") return new ChatCompletionToResponsesConverter() as unknown as RosettaRoundTrip
  if (client === "anthropic-messages" && upstream === "openai-chat") return new MessagesToChatCompletionConverter() as unknown as RosettaRoundTrip
  if (client === "anthropic-messages" && upstream === "openai-responses") return new MessagesToResponsesConverter() as unknown as RosettaRoundTrip
  if (client === "openai-responses" && upstream === "openai-chat") return new ResponsesToChatCompletionConverter() as unknown as RosettaRoundTrip
  if (client === "openai-responses" && upstream === "anthropic-messages") return new ResponsesToMessagesConverter() as unknown as RosettaRoundTrip
  return undefined
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function convertRequestBody(body: Uint8Array, resolved: ResolvedGatewayModel, client: Protocol) {
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>
  } catch {
    throw new ProtocolConversionError("Request body must be a JSON object.")
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new ProtocolConversionError("Request body must be a JSON object.")
  const upstream = resolved.upstreamProtocol
  const forcedModelEffort = !resolved.reasoningPolicy && resolved.requestDefaults?.reasoning?.mode === "override" ? resolved.requestDefaults.reasoning.effort : undefined
  const tierPayload = resolved.serviceTierOverride ? stripServiceTierFields(payload) : payload
  const clientPayload = forcedModelEffort && client !== upstream ? stripReasoningFields(tierPayload) : tierPayload
  const converter = createConverter(client, upstream)
  const normalizedClientPayload = client === "openai-responses" ? normalizeResponsesRequest(clientPayload) : clientPayload
  let converted: Record<string, unknown>
  if (!converter) converted = structuredClone(normalizedClientPayload)
  else {
    try {
      const result = objectValue(converter.convertRequest(normalizedClientPayload))
      if (!result) throw new Error("The converter did not produce a JSON request.")
      converted = result
    } catch (error) {
      if (error instanceof ProtocolConversionError) throw error
      throw new ProtocolConversionError(error instanceof Error ? error.message : "This request cannot be converted to the selected provider protocol.")
    }
  }
  // The converter may drop explicit nulls. Track client presence separately,
  // including protocol spellings that map to different upstream fields.
  const presence = structuredClone(clientPayload)
  const markMapped = (source: string, target: string) => {
    const sourcePath = source.split(".")
    let current: unknown = clientPayload
    for (const [index, part] of sourcePath.entries()) {
      const object = objectValue(current)
      if (!object) {
        if (index > 0) break
        return
      }
      if (!Object.hasOwn(object, part)) return
      current = object[part]
    }
    const parts = target.split(".")
    let object = presence
    for (const part of parts.slice(0, -1)) {
      if (Object.hasOwn(object, part) && !objectValue(object[part])) return
      object = (object[part] ??= {}) as Record<string, unknown>
    }
    object[parts[parts.length - 1]!] = null
  }
  if (upstream === "openai-responses") {
    for (const source of ["max_tokens", "max_completion_tokens"]) markMapped(source, "max_output_tokens")
    if (client === "openai-chat") {
      markMapped("response_format", "text.format")
      markMapped("verbosity", "text.verbosity")
    } else if (client === "anthropic-messages") {
      markMapped("output_config.format", "text.format")
      markMapped("system", "instructions")
    }
    if (client === "anthropic-messages") markMapped("tool_choice.disable_parallel_tool_use", "parallel_tool_calls")
    if (client === "openai-chat") {
      markMapped("functions", "tools")
      markMapped("web_search_options", "tools")
      markMapped("function_call", "tool_choice")
      markMapped("top_logprobs", "include")
      if (Array.isArray(clientPayload.messages) && clientPayload.messages.some(message => ["system", "developer"].includes(String(objectValue(message)?.role)))) presence.instructions = null
    }
  } else if (upstream === "openai-chat") {
    markMapped(client === "openai-responses" ? "max_output_tokens" : "max_tokens", "max_completion_tokens")
    if (client === "anthropic-messages") markMapped("stop_sequences", "stop")
    if (client === "openai-responses") {
      markMapped("text.format", "response_format")
      markMapped("text.verbosity", "verbosity")
    } else if (client === "anthropic-messages") markMapped("output_config.format", "response_format")
    if (client === "anthropic-messages") {
      markMapped("metadata.user_id", "user")
      markMapped("tool_choice.disable_parallel_tool_use", "parallel_tool_calls")
    }
    if (client === "openai-responses") {
      markMapped("include", "top_logprobs")
      markMapped("tools", "web_search_options")
    }
    if (client === "anthropic-messages") markMapped("tools", "web_search_options")
  } else {
    for (const source of client === "openai-responses" ? ["max_output_tokens"] : ["max_tokens", "max_completion_tokens"]) markMapped(source, "max_tokens")
    if (client === "openai-chat") markMapped("stop", "stop_sequences")
    if (client === "openai-chat") markMapped("response_format", "output_config.format")
    if (client === "openai-responses") markMapped("text.format", "output_config.format")
    if (client === "openai-chat") markMapped("user", "metadata.user_id")
    markMapped("parallel_tool_calls", "tool_choice")
    if (client === "openai-responses") markMapped("instructions", "system")
    if (client === "openai-chat") markMapped("web_search_options", "tools")
    const messages = client === "openai-chat" ? clientPayload.messages : clientPayload.input
    if (Array.isArray(messages) && messages.some(message => {
      const item = objectValue(message)
      return (item?.role === "system" || item?.role === "developer") && (client === "openai-chat" || !item.type || item.type === "message")
    })) presence.system = null
  }
  const fillAbsent = (base: Record<string, unknown>, defaults: Record<string, unknown>, present: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(defaults)) {
      const nested = objectValue(value)
      const clientNested = objectValue(present[key])
      if (Object.hasOwn(present, key) && !clientNested) continue
      if (!Object.hasOwn(base, key) && !clientNested) base[key] = structuredClone(value)
      else if (nested) {
        const existing = objectValue(base[key])
        if (existing) fillAbsent(existing, nested, clientNested || {})
        else if (!Object.hasOwn(base, key)) {
          const added: Record<string, unknown> = {}
          fillAbsent(added, nested, clientNested || {})
          if (Object.keys(added).length) base[key] = added
        }
      }
    }
  }
  if (resolved.requestDefaults?.payload) fillAbsent(converted, resolved.requestDefaults.payload, presence)
  const hasReasoning = (value: Record<string, unknown>): boolean => {
    if (["reasoning", "reasoning_effort", "thinking", "thinking_config"].some(key => Object.hasOwn(value, key))) return true
    if (Object.hasOwn(objectValue(value.output_config) || {}, "effort") || Object.hasOwn(objectValue(value.google) || {}, "thinking_config") || Object.hasOwn(objectValue(value.generationConfig) || {}, "thinkingConfig")) return true
    const extra = objectValue(value.extra_body)
    return extra ? hasReasoning(extra) : false
  }
  const defaultReasoning = resolved.requestDefaults?.reasoning
  const useDefaultReasoning = !resolved.reasoningPolicy && !hasReasoning(clientPayload) && !hasReasoning(converted)
  converted = mergeComboCustomPayload(converted, resolved.customPayload)
  if (forcedModelEffort) converted = applyReasoningOverride(converted, forcedModelEffort, upstream)
  converted = applyReasoningOverride(converted, resolved.reasoningEffort, upstream)
  converted = applyServiceTierOverride(converted, resolved.serviceTierOverride, upstream)
  converted.model = resolved.upstreamModel
  if (upstream === "openai-responses") converted = normalizeResponsesRequest(converted)
  // Provider opt-in for thinking summaries; explicit request, model, or combo
  // reasoning settings always win over the provider default.
  if (
    upstream === "openai-responses" &&
    resolved.reasoningSummaries &&
    !resolved.reasoningPolicy &&
    !(useDefaultReasoning && defaultReasoning?.mode === "provider-default") &&
    !Object.hasOwn(converted, "reasoning") &&
    !hasReasoning(clientPayload)
  ) {
    converted.reasoning = { summary: "auto" }
  }
  if (upstream === "openai-chat" && converted.stream === true) {
    converted.stream_options = { ...objectValue(converted.stream_options), include_usage: true }
  }
  converted = normalizeModelCompatibility(converted, {
    baseUrl: resolved.upstream?.baseUrl,
    model: resolved.upstreamModel,
    protocol: upstream,
  })
  const includeChatStreamUsage = client === "openai-chat" && payload.stream === true && objectValue(payload.stream_options)?.include_usage === true
  const chatChoiceCount = upstream === "openai-chat"
    ? typeof converted.n === "number" && Number.isInteger(converted.n) && converted.n >= 1 ? converted.n : 1
    : undefined
  return { body: new TextEncoder().encode(JSON.stringify(converted)), converter, stream: converted.stream === true, includeChatStreamUsage, chatChoiceCount }
}

export type PreparedProviderRequest = ReturnType<typeof convertRequestBody>

export function prepareProviderRequest(body: Uint8Array, resolved: ResolvedGatewayModel, client: Protocol): PreparedProviderRequest {
  return convertRequestBody(body, resolved, client)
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
    if (lower === "x-rawroute-retry-deadline" || lower === "x-rawroute-no-dispatch") continue
    headers.set(name, value)
  }
  headers.delete("authorization")
  headers.delete("x-api-key")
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

function eventObjects(value: unknown) {
  if (Array.isArray(value)) return value.flatMap((entry) => objectValue(entry) ? [entry as Record<string, unknown>] : [])
  return objectValue(value) ? [value as Record<string, unknown>] : []
}

function encodeSse(value: Record<string, unknown>, client: Protocol) {
  const data = JSON.stringify(value)
  const eventType = typeof value.type === "string" ? value.type : undefined
  if (client === "openai-chat") return `data: ${data}\n\n`
  if (client === "openai-responses") return `${eventType ? `event: ${eventType}\n` : ""}data: ${data}\n\n`
  return `${eventType ? `event: ${eventType}\n` : ""}data: ${data}\n\n`
}

type ParsedSseEvent = { event: string; data: string }

function findSseSeparator(buffer: string) {
  let previousStart = -1
  let previousEnd = -1
  for (let index = 0; index < buffer.length;) {
    const character = buffer[index]
    let end = index
    if (character === "\r") {
      // Hold a trailing CR until the next chunk establishes CR vs CRLF.
      if (index + 1 === buffer.length) return undefined
      end = buffer[index + 1] === "\n" ? index + 2 : index + 1
    } else if (character === "\n") end = index + 1
    else {
      previousStart = -1
      previousEnd = -1
      index += 1
      continue
    }
    if (previousEnd === index) return { start: previousStart, end }
    previousStart = index
    previousEnd = end
    index = end
  }
  return undefined
}

function takeSseEvent(buffer: string): { consumed: boolean; event?: ParsedSseEvent; frame?: string; rest: string } {
  const separator = findSseSeparator(buffer)
  if (!separator) return { consumed: false, rest: buffer }
  const raw = buffer.slice(0, separator.start)
  const rest = buffer.slice(separator.end)
  const frame = buffer.slice(0, separator.end)
  let event = ""
  const data: string[] = []
  for (const line of raw.split(/\r\n|\r|\n/)) {
    if (!line || line.startsWith(":")) continue
    if (line.startsWith("event:")) event = line.slice(6).trim()
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
  }
  return { consumed: true, event: data.length ? { event, data: data.join("\n") } : undefined, frame, rest }
}

function drainSseFrames(buffer: string, consume: (event: ParsedSseEvent) => void) {
  let rest = buffer
  while (true) {
    const next = takeSseEvent(rest)
    if (!next.consumed) return next.rest
    rest = next.rest
    if (next.event) consume(next.event)
  }
}

function observeCodexResponseIds(source: ReadableStream<Uint8Array>, abort: AbortController, capture: CodexReplayCapture) {
  const reader = source.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const observeEvent = (event: ParsedSseEvent | undefined) => {
    if (!event || event.data.trim() === "[DONE]") return
    try {
      const payload = objectValue(JSON.parse(event.data))
      if (!payload) return
      const item = objectValue(payload.item)
      if (typeof item?.id === "string") rememberCodexItem(capture, item.id)
      const response = objectValue(payload.response)
      if (["response.completed", "response.failed", "response.incomplete", "response.cancelled", "response.canceled", "error"].includes(String(payload.type)) || ["completed", "failed", "incomplete", "cancelled", "canceled"].includes(String(response?.status))) {
        rememberCodexResponse(capture, response || payload)
      }
    } catch {}
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          buffer += decoder.decode()
          if (buffer) drainSseFrames(`${buffer}\n\n`, observeEvent)
          controller.close()
          return
        }
        buffer += decoder.decode(next.value, { stream: true })
        buffer = drainSseFrames(buffer, observeEvent)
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

function convertEvent(event: ParsedSseEvent, converter: RosettaRoundTrip, client: Protocol, includeChatStreamUsage: boolean) {
  if (event.data.trim() === "[DONE]") return { output: [], terminal: true }
  let parsed: Record<string, unknown>
  try {
    const value = objectValue(JSON.parse(event.data))
    if (!value) throw new Error()
    parsed = value
  } catch {
    throw new Error("The provider returned an invalid event during protocol conversion.")
  }
  const response = objectValue(parsed.response)
  const failed = event.event.trim().toLowerCase() === "error" || ["error", "response.failed", "response.cancelled", "response.canceled"].includes(String(parsed.type)) || ["failed", "cancelled", "canceled"].includes(String(response?.status))
  if (failed) {
    const error = makeClientError(client, upstreamErrorDetails(parsed))
    const value = client === "openai-chat" ? error : { type: "error", ...error }
    return { output: [new TextEncoder().encode(encodeSse(value, client))], terminal: true, failed: true }
  }
  const convert = converter.convertStreamEvent || converter.convertStreamChunk
  if (!convert) throw new Error("The converter does not support streaming responses.")
  const converted = convert.call(converter, parsed)
  const output = eventObjects(converted).filter((value) => client !== "openai-chat" || includeChatStreamUsage || !Array.isArray(value.choices) || value.choices.length > 0 || !Object.hasOwn(value, "usage"))
  return {
    output: output.map((value) => new TextEncoder().encode(encodeSse(value, client))),
    terminal: isTerminalStreamEvent(event.event, parsed),
    failed: false,
  }
}

function convertStreamBody(source: ReadableStream<Uint8Array>, converter: RosettaRoundTrip, client: Protocol, abort: AbortController, includeChatStreamUsage: boolean) {
  const reader = source.getReader()
  const decoder = new TextDecoder()
  const queue: Uint8Array[] = []
  let buffer = ""
  let ended = false
  let terminalEventSeen = false
  let failedEventSeen = false
  const finalize = () => {
    if (terminalEventSeen) {
      if (!failedEventSeen) {
        const final = converter.flushTerminalEvents?.() ?? converter.finalizeStream?.()
        queue.push(...eventObjects(final).map((value) => new TextEncoder().encode(encodeSse(value, client))))
      }
      if (client === "openai-chat") queue.push(new TextEncoder().encode("data: [DONE]\n\n"))
    }
  }
  const readEvents = async () => {
    while (!queue.length && !ended) {
      const next = await reader.read()
      if (next.done) {
        ended = true
        buffer += decoder.decode()
        if (buffer) buffer = drainSseFrames(`${buffer}\n\n`, consumeEvent)
        finalize()
        break
      }
      buffer += decoder.decode(next.value, { stream: true })
      buffer = drainSseFrames(buffer, consumeEvent)
    }
  }
  const consumeEvent = (event: ParsedSseEvent) => {
    const converted = convertEvent(event, converter, client, includeChatStreamUsage)
    terminalEventSeen ||= converted.terminal
    failedEventSeen ||= converted.failed === true
    queue.push(...converted.output)
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        await readEvents()
        const value = queue.shift()
        if (value) controller.enqueue(value)
        else if (ended) controller.close()
      } catch (error) {
        abort.abort(error)
        await reader.cancel(error).catch(() => undefined)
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

function providerBodyLifetime(source: ReadableStream<Uint8Array>, abort: AbortController, lease?: Extract<ProviderCredentialAdmission, { ok: true }>, observer?: ProviderResponseReferenceObserver) {
  const reader = source.getReader()
  let finished = false
  let cancellation: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let timeoutError: Error | undefined
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
  const finish = () => {
    if (finished) return
    finished = true
    if (timer) clearTimeout(timer)
    try { observer?.finish() }
    finally { lease?.release() }
  }
  const cancelUpstream = (reason: unknown) => {
    abort.abort(reason)
    cancellation ??= reader.cancel(reason).then(() => undefined, () => undefined)
    return cancellation
  }
  if (lease) {
    timer = setTimeout(() => {
      const reason = new Error("Provider response stream exceeded its maximum lifetime.")
      timeoutError = reason
      void cancelUpstream(reason).then(() => {
        finish()
        try { streamController?.error(reason) } catch {}
      })
    }, PROVIDER_STREAM_LEASE_TIMEOUT_MS)
    timer.unref()
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      streamController = controller
      if (timeoutError) {
        controller.error(timeoutError)
        return
      }
      try {
        const next = await reader.read()
        if (cancellation) await cancellation
        if (timeoutError) return
        if (next.done) {
          finish()
          controller.close()
        } else {
          observer?.write(next.value)
          controller.enqueue(next.value)
        }
      } catch (error) {
        await cancelUpstream(error)
        finish()
        if (!timeoutError) controller.error(error)
      }
    },
    async cancel(reason) {
      await cancelUpstream(reason)
      finish()
    },
  })
}

function chatUsageOnly(event: ParsedSseEvent | undefined) {
  if (!event || event.data.trim() === "[DONE]") return false
  try {
    const value = objectValue(JSON.parse(event.data))
    return Boolean(value && Array.isArray(value.choices) && value.choices.length === 0 && Object.hasOwn(value, "usage"))
  } catch {
    return false
  }
}

function filterUnrequestedChatUsage(source: ReadableStream<Uint8Array>, abort: AbortController) {
  const reader = source.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const queue: Uint8Array[] = []
  let buffer = ""
  let ended = false
  const drain = () => {
    while (true) {
      const next = takeSseEvent(buffer)
      if (!next.consumed) { buffer = next.rest; return }
      buffer = next.rest
      if (next.frame && !chatUsageOnly(next.event)) queue.push(encoder.encode(next.frame))
    }
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!queue.length && !ended) {
          const next = await reader.read()
          if (next.done) {
            ended = true
            buffer += decoder.decode()
            if (buffer) {
              const final = takeSseEvent(`${buffer}\n\n`)
              if (!chatUsageOnly(final.event)) queue.push(encoder.encode(buffer))
              buffer = ""
            }
            break
          }
          buffer += decoder.decode(next.value, { stream: true })
          drain()
        }
        const value = queue.shift()
        if (value) controller.enqueue(value)
        else if (ended) controller.close()
      } catch (error) {
        abort.abort(error)
        await reader.cancel(error).catch(() => undefined)
        controller.error(error)
      }
    },
    async cancel(reason) {
      abort.abort(reason)
      await reader.cancel(reason).catch(() => undefined)
    },
  })
}

function upstreamErrorDetails(value: unknown) {
  const record = objectValue(value)
  const nested = objectValue(record?.error)
  const source = nested || record
  const sourceType = typeof source?.type === "string" && source.type !== "error" ? source.type : undefined
  const rootType = typeof record?.type === "string" && record.type !== "error" ? record.type : undefined
  const type = sourceType || rootType || (typeof source?.code === "string" ? source.code : undefined)
  const code = typeof source?.code === "string" ? source.code : typeof record?.code === "string" ? record.code : undefined
  const message = typeof source?.message === "string" ? source.message : typeof record?.message === "string" ? record.message : "The provider returned an error."
  return { message, type, code }
}

function makeClientError(protocol: Protocol, details: ReturnType<typeof upstreamErrorDetails>) {
  if (protocol === "anthropic-messages") return {
    type: "error",
    ...(details.code ? { code: details.code } : {}),
    error: { type: details.type || "api_error", ...(details.code ? { code: details.code } : {}), message: details.message },
  }
  if (protocol === "openai-responses") return { error: { type: details.type || "server_error", ...(details.code ? { code: details.code } : {}), message: details.message } }
  return { error: { type: details.type || "upstream_error", ...(details.code ? { code: details.code } : {}), message: details.message } }
}

function nativeUsage(body: Uint8Array, protocol: Protocol, contentType: string | null): UsageMetrics | undefined {
  if (!contentType?.toLowerCase().includes("json")) return undefined
  try {
    const payload = objectValue(JSON.parse(new TextDecoder().decode(body)))
    if (!payload) return undefined
    return extractUsageMetrics(payload, protocol === "anthropic-messages" ? "anthropic" : "openai")
  } catch { return undefined }
}

async function makeUpstreamResponse(request: Request, resolved: ResolvedGatewayModel, credential: ProviderApiKey | undefined, body: Uint8Array, abort: AbortController, caller?: GatewayCaller, retry?: GatewayRetry, target?: string) {
  const upstream = resolved.upstream!
  const headers = upstreamHeaders(request, upstream.headers, credential, upstream.authType, upstream.protocol)
  const signal = request.signal ? AbortSignal.any([request.signal, abort.signal]) : abort.signal
  if (upstream.codex) {
    if (!credential) throw new Error("No enabled Codex credentials are available.")
    const loadSession = () => codexSession(resolved, credential)
    const { transport, sessionState, capture, cacheSession } = codexReplayTransport(request, resolved, credential, body, caller, loadSession)
    if (cacheSession && !headers.get("session-id")) headers.set("session-id", cacheSession)
    if (retry && target) codexRetrySignals.set(signal, { retry, target })
    const send = () => transport.request(`/v1/responses${new URL(request.url).search}`, { method: "POST", headers, body: Buffer.from(body), signal, cache: "no-store" })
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
      if (!retry || !target) response = await send()
      else {
        return response
      }
    }
    if (capture) codexResponseCaptures.set(response, capture)
    return response
  }
  const response = await fetch(endpointUrl(upstream.baseUrl, upstream.protocol, new URL(request.url).search), {
    method: "POST", headers, body: Buffer.from(body), signal, cache: "no-store",
  })
  return response
}

export interface GatewayUpstreamResponse {
  response: Response
  usage?: UsageMetrics
  streamUsage?: ReturnType<typeof collectStreamUsage>
  probe?: { key: string; memberKeys: string[]; isAdmissible?: () => boolean }
}

type ProviderFailure = { status: number; statusText: string; headers: Headers; body: Uint8Array }

function responseFromProviderFailure(failure: ProviderFailure, clientProtocol: Protocol, upstreamProtocol: Protocol, terminal = false): GatewayUpstreamResponse {
  const responseHeadersForFailure = responseHeaders(failure.headers)
  if (classifyUpstreamFailure(failure.status, failure.body) === "quota") responseHeadersForFailure.set("x-rawroute-quota-failure", "1")
  if (terminal) responseHeadersForFailure.set("x-rawroute-combo-terminal", "1")
  if (clientProtocol === upstreamProtocol) {
    return { response: new Response(Buffer.from(failure.body), { status: failure.status, statusText: failure.statusText, headers: responseHeadersForFailure }) }
  }
  let payload: unknown
  try { payload = JSON.parse(new TextDecoder().decode(failure.body)) } catch { payload = undefined }
  const headers = responseHeadersForFailure
  headers.set("content-type", "application/json")
  headers.delete("content-length")
  return { response: Response.json(makeClientError(clientProtocol, upstreamErrorDetails(payload)), { status: failure.status, statusText: failure.statusText, headers }) }
}

function responseReferencesForOrdinaryRequest(body: Uint8Array, clientProtocol: Protocol, resolved: ResolvedGatewayModel, caller: GatewayCaller | undefined) {
  const upstream = resolved.upstream
  if (!caller || clientProtocol !== "openai-responses" || upstream?.protocol !== "openai-responses") return { continuation: false as const }
  const namespace = providerResponseNamespace(resolved, caller)
  let payload: Record<string, unknown> | undefined
  try { payload = objectValue(JSON.parse(new TextDecoder().decode(body))) } catch {}
  if (!payload) return { continuation: false as const, namespace }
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

function providerConfigurationMatches(provider: Provider, resolved: ResolvedGatewayModel) {
  const upstream = resolved.upstream!
  const promptCacheKey = provider.prefix === "codex"
    || provider.protocol !== "anthropic-messages" && provider.supportPromptCacheKey === true
  return provider.enabled
    && provider.prefix === resolved.providerPrefix
    && provider.baseUrl === upstream.baseUrl
    && provider.protocol === upstream.protocol
    && provider.protocol === resolved.upstreamProtocol
    && provider.authType === upstream.authType
    && providerHeadersFingerprint(provider.headers || {}) === providerHeadersFingerprint(upstream.headers)
    && (provider.prefix === "codex") === upstream.codex
    && promptCacheKey === resolved.promptCacheKey
}

async function proxyToCodexProvider(request: Request, resolved: ResolvedGatewayModel, converted: PreparedProviderRequest, clientProtocol: Protocol, caller?: GatewayCaller, retry?: GatewayRetry, probeKey?: string, onFailure?: (status: number) => void): Promise<GatewayUpstreamResponse> {
  const upstream = resolved.upstream!
  const credentials = eligibleCredentials(resolved).filter((credential): credential is ProviderApiKey => credential !== undefined)
  if (!credentials.length) return { response: localProviderError(503, "provider_credentials_unavailable", "No enabled Codex accounts are available.") }
  let preferred: ReturnType<typeof preferredCodexCredential>
  try { preferred = preferredCodexCredential(request, converted.body, resolved, caller) }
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
  const orderedCredentials = retry ? retry.orderedTargets(credentials.map(targetKey)).map(key => credentials.find(credential => targetKey(credential) === key)!) : credentials
  if (probeKey && retry) orderedCredentials.sort((a, b) => Number(targetKey(b) === probeKey) - Number(targetKey(a) === probeKey))
  const memberKeys = retry ? credentials.filter(credential => !pinned || credential.id === preferred?.credentialId).map(targetKey) : []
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
    try { response = await makeUpstreamResponse(request, resolved, credential, converted.body, abort, caller, retry, target) }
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
        return { response: lastFailure
          ? noDispatch(responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol).response)
          : localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.") }
      }
      return { response: ambiguousProviderFailure() }
    }
    if (!response.ok) {
      let body: Uint8Array
      try { body = new Uint8Array(await response.arrayBuffer()) }
      catch { abort.abort(); return { response: ambiguousProviderFailure() } }
      const failure = { status: response.status, statusText: response.statusText, headers: providerResponseHeaders(response.headers), body }
      onFailure?.(response.status)
      lastFailure = failure
      if (retry && target) {
        const details = await upstreamFailure(new Response(Buffer.from(body), { headers: failure.headers }))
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
      const streamUsage = collectStreamUsage(accountingBody, upstream.protocol === "anthropic-messages" ? "anthropic" : "openai", converted.chatChoiceCount)
      const observedBody = codexCapture ? observeCodexResponseIds(clientBody, abort, codexCapture) : clientBody
      const outputBody = converted.converter
        ? convertStreamBody(observedBody, converted.converter, clientProtocol, abort, converted.includeChatStreamUsage)
        : clientProtocol === "openai-chat" && upstream.protocol === "openai-chat" && !converted.includeChatStreamUsage
          ? filterUnrequestedChatUsage(observedBody, abort)
        : cancelablePassthrough(observedBody, abort)
      const headers = responseHeaders(response.headers)
      if (converted.converter || inferredStream) headers.set("content-type", "text/event-stream; charset=utf-8")
      return { response: new Response(outputBody, { status: response.status, statusText: response.statusText, headers }), streamUsage }
    }

    let upstreamBody: Uint8Array
    try { upstreamBody = new Uint8Array(await response.arrayBuffer()) }
    catch { abort.abort(); return { response: ambiguousProviderFailure() } }
    const codexCapture = codexResponseCaptures.get(response)
    if (codexCapture) {
      try { rememberCodexResponse(codexCapture, JSON.parse(new TextDecoder().decode(upstreamBody)) as unknown) } catch {}
    }
    const usage = nativeUsage(upstreamBody, upstream.protocol, response.headers.get("content-type"))
    if (!converted.converter) return { response: new Response(Buffer.from(upstreamBody), { status: response.status, statusText: response.statusText, headers: responseHeaders(response.headers) }), usage }
    try {
      const value = objectValue(JSON.parse(new TextDecoder().decode(upstreamBody)))
      if (!value) throw new Error("The provider returned a non-JSON response.")
      const result = objectValue(converted.converter.convertResponse(value))
      if (!result) throw new Error("The converter did not produce a JSON response.")
      const headers = responseHeaders(response.headers)
      headers.set("content-type", "application/json")
      headers.delete("content-length")
      return { response: new Response(JSON.stringify(result), { status: response.status, statusText: response.statusText, headers }), usage }
    } catch (error) {
      const message = error instanceof Error ? error.message : "The provider response could not be converted."
      return { response: localProviderError(502, "unsupported_protocol_conversion", message, { terminal: true }), usage }
    }
  }
  if (skippedByRetry && retry && retry.count === dispatchesBefore) {
    return { response: noDispatch(retry.previousFailure() || localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.")) }
  }
  return lastFailure
    ? responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol)
    : { response: localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.") }
}

async function proxyToOrdinaryProvider(request: Request, resolved: ResolvedGatewayModel, prepared: PreparedProviderRequest, clientProtocol: Protocol, caller: GatewayCaller | undefined, scheduler: ProviderCredentialScheduler, retry?: GatewayRetry, probeKey?: string, onFailure?: (status: number) => void): Promise<GatewayUpstreamResponse> {
  const upstream = resolved.upstream!
  if (!resolved.providerId) return { response: localProviderError(503, "provider_configuration_unavailable", "Provider configuration is temporarily unavailable.") }
  const body = Buffer.from(prepared.body)
  const url = endpointUrl(upstream.baseUrl, upstream.protocol, new URL(request.url).search)
  const baseHeaders = upstreamHeaders(request, upstream.headers, undefined, upstream.authType, upstream.protocol)
  const continuation = responseReferencesForOrdinaryRequest(prepared.body, clientProtocol, resolved, caller)
  if (continuation.error) return { response: continuation.error }
  const namespace = continuation.namespace
  const usesCredentialScheduler = upstream.authType !== "none"
  const responseCaptureEnabled = namespace !== undefined && clientProtocol === "openai-responses" && upstream.protocol === "openai-responses"
  const attemptedCredentialIds = new Set<string>()
  const sessionScopeHash = caller ? sessionPromptCacheScope(request.headers, caller.workspaceId, caller.gatewayKeyId) : undefined
  const targetKey = (credential: ProviderApiKey | undefined) => retry?.key(resolved.shared?.ownerWorkspaceId || currentWorkspaceId(), resolved.providerId!, resolved.upstreamModel, credential?.id || "__none__")
  let lastFailure: ProviderFailure | undefined
  let override = probeKey
  const dispatchesAtEntry = retry?.count
  let skippedByRetry = false
  let skippedFailure: Response | undefined
  let memberKeys: string[] = []

  while (true) {
    if (request.signal.aborted) throw request.signal.reason
    if (retry && gatewayDrainSignal().aborted) return { response: localProviderError(503, "gateway_draining", "Gateway is draining requests for maintenance.", { terminal: true }) }
    type DispatchResult =
      | { kind: "dispatched"; pending: Promise<Response>; abort: AbortController; credential?: ProviderApiKey; lease?: Extract<ProviderCredentialAdmission, { ok: true }> }
      | { kind: "retry" }
      | { kind: "aborted" }
      | { kind: "blocked"; response: Response }
    let dispatch: DispatchResult
    try {
      dispatch = await withProviderCredentialRoutingSnapshot(resolved.providerId, (snapshot): DispatchResult => {
        if (!snapshot.provider || !providerConfigurationMatches(snapshot.provider, resolved)) {
          if (lastFailure) return { kind: "blocked", response: responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol).response }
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
          if (lastFailure) return { kind: "blocked", response: responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol).response }
          return { kind: "blocked", response: localProviderError(503, "provider_credentials_unavailable", "No enabled provider credentials are available.") }
        }
        if (upstream.authType === "none" && attemptedCredentialIds.has("__none__")) {
          return { kind: "blocked", response: lastFailure
            ? responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol).response
            : localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.") }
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

        if (retry) memberKeys = credentials.filter(candidate => !continuation.credential || (candidate?.id || null) === continuation.credential.credentialId).map(candidate => targetKey(candidate)!)
        if (retry) for (const candidate of credentials) {
          const key = targetKey(candidate)!
          if (!retry.canDispatch(key)) {
            attemptedCredentialIds.add(candidate?.id || "__none__")
            skippedByRetry = true
            if (!skippedFailure && retry.previousFailure()) skippedFailure = retry.previousFailure()
          }
        }
        if (upstream.authType === "none" && attemptedCredentialIds.has("__none__")) {
          return { kind: "blocked", response: lastFailure ? responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol).response : localProviderError(503, "provider_credentials_unavailable", "Provider credentials are unavailable.") }
        }

        let credential: ProviderApiKey | undefined
        let lease: Extract<ProviderCredentialAdmission, { ok: true }> | undefined
        if (usesCredentialScheduler) {
          const eligible = credentials.filter((value): value is ProviderApiKey => value !== undefined)
          const rotate = retry && (override !== undefined || retry.hasDispatched(eligible.map(candidate => targetKey(candidate)!)))
          const ordered = rotate && retry
            ? retry.orderedTargets(eligible.map(candidate => targetKey(candidate)!)).map(key => eligible.find(candidate => targetKey(candidate) === key)!)
            : eligible
          if (override) ordered.sort((a, b) => Number(targetKey(b) === override) - Number(targetKey(a) === override))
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
              return { kind: "blocked", response: noDispatch(responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol).response) }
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
            return { kind: "blocked", response: lastFailure
              ? responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol).response
              : localProviderError(503, "provider_credentials_unavailable", "No enabled provider credentials are available.") }
          }
        }

        if (credential) {
          const resolvedCredential = upstream.apiKeys.find((candidate) => candidate.id === credential!.id)
          if (!resolvedCredential || credentialFingerprint(resolvedCredential) !== credentialFingerprint(credential)) {
            lease?.cancelBeforeDispatch()
            if (continuation.continuation) return { kind: "blocked", response: continuationUnavailable() }
            if (lastFailure) return { kind: "blocked", response: responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol).response }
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
          const signal = request.signal ? AbortSignal.any([request.signal, abort.signal]) : abort.signal
          const pending = fetch(url, { method: "POST", headers, body, signal, cache: "no-store", redirect: "manual" })
          const key = targetKey(credential)
          if (retry && key) retry.dispatched(key)
          lease?.markDispatched()
          dispatched = true
          return { kind: "dispatched", pending, abort, credential, lease }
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
      return { response: lastFailure && !continuation.continuation
        ? noDispatch(responseFromProviderFailure(lastFailure, clientProtocol, upstream.protocol).response)
        : localProviderError(503, "provider_configuration_unavailable", "Provider configuration is temporarily unavailable.", { terminal: continuation.continuation }) }
    }
    if (dispatch.kind === "blocked") {
      if (retry && retry.count === dispatchesAtEntry && skippedByRetry) recordLog("gateway.retry.stopped", { reason: "no_retryable_targets" })
      const response = retry && retry.count === dispatchesAtEntry ? skippedFailure || retry.previousFailure() || dispatch.response : dispatch.response
      return { response: retry && retry.count === dispatchesAtEntry && (skippedByRetry || dispatch.response.headers.get("x-rawroute-no-dispatch") === "1") ? noDispatch(response) : response }
    }
    if (dispatch.kind === "aborted") throw request.signal.reason
    if (dispatch.kind === "retry") continue
    const { abort, credential, lease } = dispatch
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
      const failure = { status: response.status, statusText: response.statusText, headers: providerResponseHeaders(response.headers), body: responseBody }
      onFailure?.(response.status)
      lastFailure = failure
      const key = targetKey(credential)
      if (retry && key) {
        const details = await upstreamFailure(new Response(Buffer.from(responseBody), { headers: failure.headers }))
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
        const lifetimeBody = providerBodyLifetime(response.body, abort, lease, observer)
        const [clientBody, accountingBody] = lifetimeBody.tee()
        const streamUsage = collectStreamUsage(accountingBody, upstream.protocol === "anthropic-messages" ? "anthropic" : "openai", prepared.chatChoiceCount)
        const outputBody = prepared.converter
          ? convertStreamBody(clientBody, prepared.converter, clientProtocol, abort, prepared.includeChatStreamUsage)
          : clientProtocol === "openai-chat" && upstream.protocol === "openai-chat" && !prepared.includeChatStreamUsage
            ? filterUnrequestedChatUsage(clientBody, abort)
            : cancelablePassthrough(clientBody, abort)
        const headers = responseHeaders(response.headers)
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
      if (responseCaptureEnabled && response.headers.get("content-type")?.toLowerCase().includes("json")) {
        try { rememberProviderResponseValue(namespace!, { credentialId: credential?.id || null, ...(credential ? { keyFingerprint: credentialFingerprint(credential) } : {}) }, JSON.parse(new TextDecoder().decode(responseBody)), true) } catch {}
      }
      const usage = nativeUsage(responseBody, upstream.protocol, response.headers.get("content-type"))
      if (!prepared.converter) return { response: new Response(Buffer.from(responseBody), { status: response.status, statusText: response.statusText, headers: responseHeaders(response.headers) }), usage }
      try {
        const value = objectValue(JSON.parse(new TextDecoder().decode(responseBody)))
        if (!value) throw new Error("The provider returned a non-JSON response.")
        const result = objectValue(prepared.converter.convertResponse(value))
        if (!result) throw new Error("The converter did not produce a JSON response.")
        const headers = responseHeaders(response.headers)
        headers.set("content-type", "application/json")
        headers.delete("content-length")
        return { response: new Response(JSON.stringify(result), { status: response.status, statusText: response.statusText, headers }), usage }
      } catch (error) {
        const message = error instanceof Error ? error.message : "The provider response could not be converted."
        return { response: localProviderError(502, "unsupported_protocol_conversion", message, { terminal: true }), usage }
      }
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
  onFailure?: (status: number) => void,
): Promise<GatewayUpstreamResponse> {
  const upstream = resolved.upstream
  if (!upstream) return { response: Response.json({ error: { message: "Provider configuration is unavailable." } }, { status: 503 }) }
  if (upstream.codex) return proxyToCodexProvider(request, resolved, prepared, clientProtocol, caller, retry, probeKey, onFailure)
  return proxyToOrdinaryProvider(request, resolved, prepared, clientProtocol, caller, scheduler, retry, probeKey, onFailure)
}
