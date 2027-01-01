import { createHash } from "node:crypto"
import { audioRequest } from "./audio"
import { imagesRequest } from "./images"
import { realtimeHttp } from "./realtime-http"
import {
  comboMemberRequest, confirmedLimitError, decodePayload, forwardedReasoningEffort, memberProbe,
  probeFailureMessage, requestItemCount, requestToolCount, routingErrorCode, routingErrorMessage,
} from "@zenmux/rosetta-ai/rawroute"
import { admitGatewayExecution, gatewayDrainSignal } from "./admission"
import { authenticateProxyKey } from "../auth"
import { assertUnlimitedModelsAllowed, BudgetDeniedError, BudgetModelExcludedError, BudgetPricingUnavailableError, createGatewayUsageEvent, getBudgetRequestState, recordUsageEvent, releaseBudgetReservation, reserveBudgetAdmission, type BudgetReservation } from "../analytics"
import { scheduleCodexModelRefresh } from "../codex/model-refresh"
import { trackBackgroundTask } from "@rawroute/platform/server/background-tasks"
import { gatewayModelListing } from "./model-listing"
import { comboMembers, normalizeModelDefaultPayload, normalizeComboCustomPayload } from "../../contracts/combo-reasoning"
import { normalizeRequestLogMetadata, type RequestLogMetadata } from "../request-log-metadata"
import { recordLog } from "../logging"
import type { UsageMetrics } from "../usage-metrics"
import { listAliases, listCombos, listModels, listProviders, listProviderApiKeys } from "../store"
import type { ComboMember, Protocol, UsageEvent } from "../../contracts/domain"
import { currentWorkspaceId, runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { runWithGatewayAuditIdentity } from "@rawroute/observability/server/audit-context"

import { listSharedModelsForRecipient } from "../model-shares"
import { getWorkspace } from "@rawroute/platform/server/runtime"
import { upstreamFailure } from "../upstream-failure"
import { GatewayModelResolutionError, resolveGatewayModel } from "./model-resolution"
import type { ResolvedGatewayModel } from "./model-resolution"
import { collectStreamUsage } from "./stream-usage"
import { sessionPromptCacheScope } from "./prompt-cache"
import { comboAffinity, comboSessionConsumerKey, comboSessionKey, type ComboTurn } from "./combo-affinity"
import { responseRouteScope, responseState, responseStateMissing, type ContinuationState } from "./response-state"
import { hasNativeContinuationReferences, prepareProviderRequest, ProtocolConversionError, proxyToProvider, responseHeaders } from "./transport"
import { requestServiceTier, serviceTierProfile } from "../../contracts/service-tier"
import { classifyUpstreamFailure, GatewayRetry, type GatewayRetryOptions } from "./retry"
import { retryAfterMs, routingUnavailable } from "./retry-failure"

let retryOptionsForTests: GatewayRetryOptions | undefined
export function setGatewayRetryOptionsForTests(options?: GatewayRetryOptions) {
  retryOptionsForTests = options
}

type InferenceBody = { body: Uint8Array; payload: Record<string, unknown> | undefined }

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function hasUsefulCompletionContent(value: unknown) {
  if (typeof value === "string") return value.trim().length > 0
  if (Array.isArray(value)) return value.length > 0
  const object = objectRecord(value)
  return object !== undefined && Object.keys(object).length > 0
}

function hasMeaningfulJsonCompletion(payload: Record<string, unknown>) {
  if (Array.isArray(payload.choices) && payload.choices.length > 0) return true
  if (Array.isArray(payload.output) && payload.output.length > 0) return true
  if (hasUsefulCompletionContent(payload.content)) return true
  const message = objectRecord(payload.message)
  if (message && hasUsefulCompletionContent(message.content)) return true

  const type = typeof payload.type === "string" ? payload.type.trim().toLowerCase() : ""
  const completedEnvelope = new Set(["response.completed", "response.done", "message.completed", "message.stop", "message_stop"])
  if (!completedEnvelope.has(type)) return false
  const response = objectRecord(payload.response)
  const responseMessage = objectRecord(response?.message)
  return Boolean(response && (
    (Array.isArray(response.output) && response.output.length > 0)
    || hasUsefulCompletionContent(response.content)
    || (responseMessage && hasUsefulCompletionContent(responseMessage.content))
  ))
}

function completedJsonNormally(payload: Record<string, unknown> | undefined) {
  if (!payload) return false
  const response = objectRecord(payload.response)
  const status = typeof payload.status === "string" ? payload.status.trim().toLowerCase() : ""
  const responseStatus = typeof response?.status === "string" ? response.status.trim().toLowerCase() : ""
  const failedStatuses = new Set(["failed", "incomplete", "cancelled", "canceled"])
  return (payload.error === undefined || payload.error === null)
    && (response?.error === undefined || response.error === null)
    && !failedStatuses.has(status)
    && !failedStatuses.has(responseStatus)
    && hasMeaningfulJsonCompletion(payload)
}

function completionDetails(durationMs: number, ttftMs: number | undefined, usage: UsageMetrics | undefined) {
  return { durationMs, ttftMs, usageKnown: usage !== undefined, inputTokens: usage?.input, cachedTokens: usage?.cached, outputTokens: usage?.output }
}


function protocolForPath(path: string): Protocol | undefined {
  const normalized = path.toLowerCase()
  if (normalized === "/v1/chat/completions" || normalized === "/openai/v1/chat/completions") return "openai-chat"
  if (normalized === "/v1/messages" || normalized === "/openai/v1/messages") return "anthropic-messages"
  if (normalized === "/v1/responses" || normalized === "/openai/v1/responses" || normalized === "/backend-api/codex/responses") return "openai-responses"
  return undefined
}

function supportedInferencePath(path: string) {
  // Route the existing OpenAI/Anthropic endpoints; v1beta has no declared protocol contract.
  return protocolForPath(path) !== undefined
}

function supportedCatalogPath(path: string) {
  const normalized = path.toLowerCase()
  return normalized === "/v1/models" || normalized === "/openai/v1/models"
}

function protocolForLogPath(path: string): Protocol | "catalog" | "unsupported" {
  if (supportedCatalogPath(path)) return "catalog"
  return protocolForPath(path) || "unsupported"
}

export interface ComboMemberTestResult {
  modelId: string
  status: "verified" | "unverified" | "invalid"
  httpStatus?: number
  message: string
  latencyMs: number
}

export async function testComboMemberPolicy(member: ComboMember, modelDraft=false): Promise<ComboMemberTestResult> {
  const started = Date.now()
  let customPayload: Record<string, unknown> | undefined
  try { customPayload = (modelDraft ? normalizeModelDefaultPayload : normalizeComboCustomPayload)(member.customPayload) }
  catch (error) { return { modelId: member.modelId, status: "invalid", message: error instanceof Error ? error.message : "Custom payload is invalid.", latencyMs: 0 } }

  try {
    const resolved = await resolveGatewayModel(member.modelId, member.sharedModelId)

    const { testCustomPayload, applied, body } = memberProbe({ ...member, customPayload }, modelDraft, resolved.requestDefaults?.serviceTier)
    const tested = { ...resolved, ...(modelDraft ? {requestDefaults:{payload:testCustomPayload}}:{}), reasoningEffort: applied.effort, reasoningPolicy: applied.reasoningPolicy, serviceTierOverride: applied.serviceTierOverride, customPayload: applied.customPayload }
    const request = new Request("http://rawroute.internal/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body, signal: AbortSignal.timeout(20_000) })
    const prepared = prepareProviderRequest(body, tested, "openai-chat")
    let response: Response
    if (tested.shared) {
      const ownerWorkspace = await getWorkspace(tested.shared.ownerWorkspaceId)
      if (!ownerWorkspace) return { modelId: member.modelId, status: "unverified", message: "Shared model owner is no longer available.", latencyMs: Date.now() - started }
      response = (await runInWorkspace(ownerWorkspace, () => proxyToProvider(request, tested, prepared, "openai-chat"))).response
    } else response = (await proxyToProvider(request, tested, prepared, "openai-chat")).response
    if (response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return { modelId: member.modelId, status: "verified", httpStatus: response.status, message: "Upstream accepted the streaming member policy.", latencyMs: Date.now() - started }
    }
    const responseText = (await response.text()).slice(0, 500)
    const message = probeFailureMessage(responseText) || `Upstream returned ${response.status}.`
    const invalid = response.status === 400 || response.status === 404 || response.status === 422
    return { modelId: member.modelId, status: invalid ? "invalid" : "unverified", httpStatus: response.status, message, latencyMs: Date.now() - started }
  } catch (error) {
    return { modelId: member.modelId, status: "unverified", message: error instanceof Error ? error.message : "Unable to reach the upstream.", latencyMs: Date.now() - started }
  }
}

async function canonicalModelsResponse() {
  scheduleCodexModelRefresh()
  const [models, providers, aliases, combos] = await Promise.all([listModels(), listProviders(), listAliases(), listCombos()])
  const provider = providers.find(p => p.prefix === "codex")
  const needsShares = aliases.some(alias => alias.sharedModelId) || combos.some(combo => combo.members.some(member => member.sharedModelId))
  const [accounts, sharedModels] = await Promise.all([
    provider?.enabled ? listProviderApiKeys(provider.id) : [],
    needsShares ? listSharedModelsForRecipient() : [],
  ])
  const data = gatewayModelListing(providers, models, aliases, combos, sharedModels, accounts)
  return Response.json({ object: "list", data }, { headers: { "cache-control": "no-store" } })
}

export async function proxyGatewayRequest(request: Request, path = new URL(request.url).pathname) {
  if (path.startsWith("/v1/realtime/")) return realtimeHttp(request, path)
  const inference = request.method === "POST" && supportedInferencePath(path)
  const authenticated = await authenticateProxyKey(request)
  if (!authenticated) {
    recordLog("gateway.authentication.rejected", { protocol: protocolForLogPath(path) }, { level: "warn" })
    const rejected = new Response(JSON.stringify({ error: { message: "Invalid gateway API key." } }), { status: 401, headers: { "content-type": "application/json" } })
    return inference ? responseWithoutComboHeaders(rejected, false, true) : rejected
  }
  const authenticatedAt = new Date().toISOString()
  if (path === "/v1/images/generations" || path === "/openai/v1/images/generations") {
    return runWithGatewayAuditIdentity(authenticated.apiKey.id, () => runInWorkspace(authenticated.workspace, () => imagesRequest(request, authenticated.apiKey.id)))
  }
  return runWithGatewayAuditIdentity(authenticated.apiKey.id, () => runInWorkspace(authenticated.workspace, () => path.startsWith("/v1/audio/") ? audioRequest(request, path) : proxyGatewayRequestInWorkspace(request, path, authenticated.apiKey, authenticatedAt)))
    .then(normalizeRoutingFailure)
    .then(response => responseWithoutComboHeaders(response, false, inference))
}

async function releaseBudgetReservationWithLog(reservation: BudgetReservation | undefined) {
  try {
    await releaseBudgetReservation(reservation)
  } catch (error) {
    recordLog("gateway.unable.to.release.routing.lease", { error: error instanceof Error ? error.message : "Unknown error" }, { level: "warn" })
  }
}

function responseWithoutComboHeaders(response: Response, keepQuotaFailure = false, inferenceFailure = false) {
  const headers = responseHeaders(response.headers)
  headers.delete("x-rawroute-combo-terminal")
  headers.delete("x-rawroute-combo-member-unavailable")
  headers.delete("x-rawroute-retry-deadline")
  headers.delete("x-rawroute-no-dispatch")
  if (!keepQuotaFailure) headers.delete("x-rawroute-quota-failure")
  if (inferenceFailure && !response.ok) {
    headers.set("x-should-retry", "false")
    if (response.status >= 300 && response.status < 400) headers.delete("location")
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

function excludedModelResponse(error: BudgetModelExcludedError) {
  return Response.json({ error: { message: error.message, code: error.code } }, {
    status: error.status,
  })
}

export async function normalizeRoutingFailure(response: Response) {
  const headers = responseHeaders(response.headers)
  if (response.status !== 429) {
    if (!headers.has("retry-after")) return response
    // Clear temporary overload hints stay useful; other failures must not make
    // coding clients wait on an unrelated Retry-After.
    const keepRetryAfter = (response.status === 503 || response.status === 529)
      && retryAfterMs(headers, Date.now()) !== undefined
    if (keepRetryAfter) return response
    headers.delete("retry-after")
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }

  const body = new Uint8Array(await response.arrayBuffer())
  const payload = response.headers.get("content-type")?.toLowerCase().includes("json")
    ? decodePayload(body)
    : undefined
  const code = routingErrorCode(payload)
  const message = routingErrorMessage(payload).toLowerCase()
  const localProviderRpmLimit = code === "provider_credential_rpm_limit"
  const localProviderTpmLimit = code === "provider_credential_tpm_limit"
  const localProviderConcurrencyLimit = code === "provider_credential_concurrency_limit"
  const failureClass = classifyUpstreamFailure(response.status, body, headers)
  if (failureClass === "cooldown" || failureClass === "model") return routingUnavailable(headers)
  const providerLimit = response.headers.get("x-rawroute-quota-failure") === "1" || failureClass === "quota" || failureClass === "rate-limit"
  const confirmedLimit = localProviderRpmLimit || localProviderTpmLimit || localProviderConcurrencyLimit || providerLimit || confirmedLimitError(code, message)
  if (confirmedLimit) {
    if (headers.has("retry-after") && retryAfterMs(headers, Date.now()) === undefined) headers.delete("retry-after")
    return new Response(body, { status: response.status, statusText: response.statusText, headers })
  }

  return routingUnavailable(headers)
}

export async function proxyGatewayRequestInWorkspace(request: Request, path: string, apiKey: { id: string; name?: string }, authenticatedAt = new Date().toISOString()) {
  const isInference = request.method === "POST" && supportedInferencePath(path)
  if (!isInference) {
    if (request.method === "GET" && supportedCatalogPath(path)) {
      const response = await canonicalModelsResponse()
      recordLog("gateway.catalog.served", { apiKeyId: apiKey.id, status: response.status, protocol: "catalog" })
      return response
    }
    return Response.json({ error: { message: "This gateway route is not supported." } }, { status: 404 })
  }
  let release: () => void
  try { release = admitGatewayExecution() }
  catch { return Response.json({ error: { message: "Gateway is draining requests for maintenance." } }, { status: 503 }) }
  try { return await routeGatewayInference(request, path, apiKey, authenticatedAt) }
  finally { release() }
}

async function routeGatewayInference(request: Request, path: string, apiKey: { id: string; name?: string }, authenticatedAt: string) {
  const rawBody = new Uint8Array(await request.arrayBuffer())
  const payload = decodePayload(rawBody)
  const parsedBody = { body: rawBody, payload }
  const requestedModel = typeof payload?.model === "string" ? payload.model.trim() : ""
  const protocol = protocolForPath(path)!
  const state = protocol === "openai-responses" && payload
    ? responseState.resolve(payload, { workspaceId: currentWorkspaceId(), keyId: apiKey.id, model: requestedModel })
    : undefined
  if (state instanceof Response) return state
  const attempt: RequestAttempt = { state, authenticatedAt, requestId: crypto.randomUUID(), requestedModel: typeof payload?.model === "string" ? payload.model : undefined, requestedServiceTier: requestServiceTier(payload || {}, serviceTierProfile(protocol)), attemptIndex: 0, last: true }
  const retry = new GatewayRetry(retryOptionsForTests)
  const retrySignal = AbortSignal.any([request.signal, gatewayDrainSignal()])
  if (!requestedModel) return proxyGatewaySingleRequest(request, path, apiKey, parsedBody, attempt, retry)
  const combo = (await listCombos()).find((entry) => entry.combo === requestedModel)
  if (!combo) {
    let response: Response
    let previousAttempt: RequestAttempt | undefined
    let probeKey: string | undefined
    do {
      const current: RequestAttempt = { ...attempt, pending: undefined, probeKey, probe: undefined }
      probeKey = undefined
      const before = retry.count
      const ready = retry.readyTargets()
      try { response = await proxyGatewaySingleRequest(request, path, apiKey, parsedBody, current, retry) }
      catch (error) {
        if (previousAttempt) await flushAttempt(previousAttempt, !current.pending)
        await flushAttempt(current, true)
        throw error
      }
      const recordedCurrent = Boolean(current.pending)
      if (current.pending) {
        if (previousAttempt) await flushAttempt(previousAttempt, false)
        previousAttempt = current
        attempt.attemptIndex = current.attemptIndex + 1
      }
      if (response.headers.get("x-rawroute-no-dispatch") === "1" && retry.count === before) {
        response = retry.previousFailure() ?? response
      }
      if (response.ok || response.headers.get("x-rawroute-combo-terminal") === "1" || gatewayDrainSignal().aborted) {
        if (previousAttempt) await flushAttempt(previousAttempt, !response.ok || recordedCurrent)
        return response
      }
      if (current.probe) {
        const offered = current.probe
        const waited = await retry.waitForProbe(offered.key, retrySignal, offered.memberKeys).catch(async (error: unknown) => {
          if (request.signal.aborted) { if (previousAttempt) await flushAttempt(previousAttempt, true); throw error }
          return false
        })
        if (waited) probeKey = offered.key
      }
      if ((current.resumeMember || current.probe) && !gatewayDrainSignal().aborted && !retry.stopped) {
        await response.body?.cancel().catch(() => undefined)
        continue
      }
      // A credential can disappear or fail preparation while this request is asleep.
      if (retry.round > 0 && retry.count === before) retry.retireUnadmittedReady(ready)
      const again = await retry.nextRound(retrySignal).catch(async (error: unknown) => { if (request.signal.aborted) { if (previousAttempt) await flushAttempt(previousAttempt, true); throw error }; return false })
      if (!again) { if (previousAttempt) await flushAttempt(previousAttempt, true); recordLog("gateway.retry.stopped", { reason: retry.stopReason() }); return response }
      await response.body?.cancel().catch(() => undefined)
    } while (true)
  }
  attempt.routeName = combo.name.trim() || combo.combo
  try { await assertUnlimitedModelsAllowed([requestedModel]) }
  catch (error) { if (error instanceof BudgetModelExcludedError) return excludedModelResponse(error); throw error }

  let lastResponse: Response | undefined
  let lastAttempt: RequestAttempt | undefined
  const members = comboMembers(combo)
  const comboRevision = createHash("sha256").update(JSON.stringify(members.map(member => [
    member.modelId,
    member.sharedModelId ?? null,
    member.reasoning?.effort ?? null,
    member.reasoning?.mode ?? null,
    member.serviceTier ?? null,
    member.customPayload ?? null,
  ]))).digest("hex")
  const affinityContext = {
    workspaceId: currentWorkspaceId(),
    gatewayKeyId: apiKey.id,
    comboId: combo.id,
    revision: comboRevision,
    protocol,
  }
  const sessionKey = state?.entry || hasNativeContinuationReferences(payload!, protocol)
    ? undefined
    : comboSessionKey(request.headers, affinityContext)
  const affinityTurn = sessionKey
    ? comboAffinity.beginTurn(sessionKey, Date.now(), comboSessionConsumerKey(affinityContext), members.length)
    : undefined
  const preferredMember = sessionKey ? comboAffinity.preferredMember(sessionKey, Date.now()) : undefined
  const orderedIndices = preferredMember !== undefined && preferredMember < members.length
    ? [preferredMember, ...members.map((_, index) => index).filter(index => index !== preferredMember)]
    : members.map((_, index) => index)
  let attemptIndex = 0
  let continuationRouteFound = false
  do {
  const roundDispatches = retry.count
  const ready = retry.readyTargets()
  for (let orderedPosition = 0; orderedPosition < orderedIndices.length; orderedPosition++) {
    const memberIndex = orderedIndices[orderedPosition]!
    const member = members[memberIndex]!
    if (!retry.useMember(memberIndex)) continue
    const memberModelId = member.modelId
    if (request.signal.aborted) { if (lastAttempt) await flushAttempt(lastAttempt, true); throw request.signal.reason }
    if (gatewayDrainSignal().aborted || retry.stopped) break
    const resolved = await resolveGatewayModel(memberModelId, member.sharedModelId).catch(() => undefined)
    if (member.sharedModelId && !resolved) continue
    if (state?.entry) {
      if (!resolved || state.entry.route !== responseRouteScope(resolved, JSON.stringify([combo.id, memberIndex]))) continue
      continuationRouteFound = true
    }
    let memberParsedBody: InferenceBody
    let reasoningEffort: string | undefined
    let reasoningPolicy: boolean | undefined
    let serviceTierOverride: string | undefined
    let customPayload: Record<string, unknown> | undefined
    try {
      const applied = comboMemberRequest(payload!, member, resolved?.requestDefaults?.serviceTier)
      // comboMemberRequest substitutes the member ID only in the serialized body.
      memberParsedBody = { body: new TextEncoder().encode(applied.body), payload: { ...applied.payload, model: memberModelId } }
      reasoningEffort = applied.effort
      reasoningPolicy = applied.reasoningPolicy
      serviceTierOverride = applied.serviceTierOverride
      customPayload = applied.customPayload
    } catch (error) {
      recordLog("gateway.combo.member.policy.is.invalid", { comboId: combo.id, memberModelId, error: error instanceof Error ? error.message : "Unknown error" }, { level: "warn" })
      continue
    }
    const dispatchesBefore = retry.count
    const memberAttempt: RequestAttempt = {
      ...attempt,
      attemptIndex,
      last: false,
      responseStateMember: JSON.stringify([combo.id, memberIndex]),
      affinity: sessionKey && affinityTurn ? { key: sessionKey, turn: affinityTurn, memberIndex } : undefined,
    }
    retry.reserveFallback = !state?.entry && orderedPosition + 1 < orderedIndices.length
    let response: Response
    try { response = await normalizeRoutingFailure(await proxyGatewaySingleRequest(request, path, apiKey, memberParsedBody, memberAttempt, retry, resolved ? { ...resolved, reasoningEffort, reasoningPolicy, serviceTierOverride, customPayload } : undefined, requestedModel)) }
    catch (error) {
      if (lastAttempt) await flushAttempt(lastAttempt, !memberAttempt.pending)
      await flushAttempt(memberAttempt, true)
      throw error
    } finally {
      retry.reserveFallback = false
    }
    retry.rememberMember(memberIndex)
    if (memberAttempt.pending) attemptIndex = memberAttempt.attemptIndex + 1
    if (response.ok || response.headers.get("x-rawroute-combo-terminal") === "1") {
      if (lastAttempt) await flushAttempt(lastAttempt, !memberAttempt.pending && !response.ok)
      await flushAttempt(memberAttempt, true)
      if (response.ok && response.headers.get("content-type")?.toLowerCase().includes("text/event-stream") !== true) {
        recordComboAffinitySuccess(memberAttempt, memberAttempt.completedUsage)
      }
      if (lastResponse) void lastResponse.body?.cancel().catch(() => undefined)
      return responseWithoutComboHeaders(response, true)
    }
    if (!lastResponse || retry.count > dispatchesBefore) {
      if (memberAttempt.pending) {
        if (lastAttempt) await flushAttempt(lastAttempt, false)
        lastAttempt = memberAttempt
      }
      if (lastResponse) void lastResponse.body?.cancel().catch(() => undefined)
      lastResponse = response
    } else void response.body?.cancel().catch(() => undefined)
    if (retry.stopped || gatewayDrainSignal().aborted) break
    if (memberAttempt.resumeMember) {
      orderedPosition--
      continue
    }
    recordLog("gateway.combo.member.failed.trying.next", { comboId: combo.id, memberModelId, status: response.status }, { level: "warn" })
    if (retry.isPinned) break
  }
  if (retry.round > 0 && retry.count === roundDispatches) retry.retireUnadmittedReady(ready)
  } while (!gatewayDrainSignal().aborted && await retry.nextRound(retrySignal).catch(async (error: unknown) => { if (request.signal.aborted) { if (lastAttempt) await flushAttempt(lastAttempt, true); throw error }; return false }))
  if (lastAttempt) await flushAttempt(lastAttempt, true)
  if (state?.entry && !continuationRouteFound && !gatewayDrainSignal().aborted) return responseStateMissing()
  if (!gatewayDrainSignal().aborted) recordLog("gateway.retry.stopped", { reason: retry.stopReason() })
  return responseWithoutComboHeaders(lastResponse || new Response(JSON.stringify({ error: { message: "No combo models are available." } }), { status: 503, headers: { "content-type": "application/json" } }), true)
}

type RequestAttempt = { state?: ContinuationState; responseStateMember?: string; routeName?: string; authenticatedAt: string; requestId: string; requestedModel?: string; requestedServiceTier?: string; attemptIndex: number; last: boolean; pending?: GatewayUsageRecordingInput; probe?: { key: string; memberKeys: string[]; isAdmissible?: () => boolean }; probeKey?: string; resumeMember?: boolean; estimatedInput?: number; completedUsage?: UsageMetrics; completedNormally?: boolean; affinity?: { key: string; turn: ComboTurn; memberIndex: number } }

function recordComboAffinitySuccess(attempt: RequestAttempt, usage: UsageMetrics | undefined) {
  if (!attempt.completedNormally || !attempt.affinity || attempt.estimatedInput === undefined) return
  comboAffinity.recordSuccess(attempt.affinity.key, attempt.affinity.turn, attempt.affinity.memberIndex, {
    estimatedInput: attempt.estimatedInput,
    inputTokens: usage?.input,
    cachedTokens: usage?.cached,
  })
}

async function flushAttempt(attempt: RequestAttempt, final: boolean) {
  if (!attempt.pending) return
  const pending = attempt.pending
  attempt.pending = undefined
  await recordGatewayUsageWithRetry({ ...pending, requestFinal: final }).catch(() => recordLog("gateway.unable.to.persist.usage.event", {}, { level: "warn" }))
}

function attemptMetadata(attempt: RequestAttempt | undefined, response?: Response) {
  if (!attempt) return {}
  return { requestId: attempt.requestId, requestedModel: attempt.requestedModel, attemptIndex: attempt.attemptIndex, requestFinal: attempt.last || response?.ok === true || response?.headers.get("x-rawroute-combo-terminal") === "1" }
}

async function proxyGatewaySingleRequest(request: Request, path: string, apiKey: { id: string; name?: string }, { body, payload }: InferenceBody, attempt: RequestAttempt, retry: GatewayRetry, preResolved?: ResolvedGatewayModel, requestedCombo?: string) {
  const parsed = payload || {}
  const estimate = { model: typeof parsed.model === "string" ? parsed.model : "unknown" }
  const protocol = protocolForPath(path)!
  let resolvedModel: ResolvedGatewayModel
  try {
    resolvedModel = preResolved || await resolveGatewayModel(estimate.model)
  } catch (error) {
    if (attempt.state?.entry && error instanceof GatewayModelResolutionError && error.code === "model_not_found") return responseStateMissing()
    const resolution = error instanceof GatewayModelResolutionError
      ? error
      : new GatewayModelResolutionError("Model resolver is unavailable.", 503, "model_resolver_unavailable")
    recordLog("gateway.model.resolution.failed", { model: estimate.model, errorCode: resolution.code, status: resolution.status }, { level: resolution.status === 400 ? "warn" : "error" })
    return new Response(JSON.stringify({ error: { message: resolution.message, code: resolution.code } }), {
      status: resolution.status,
      headers: {
        "content-type": "application/json",
      },
    })
  }
  const routing: NonNullable<UsageEvent["routing"]> = {
    modelId: resolvedModel.pricingGatewayModelId,
    modelName: resolvedModel.modelName,
    routeName: attempt?.routeName || resolvedModel.aliasName,
  }
  let releaseExecution: (() => void) | undefined
  try { releaseExecution = admitGatewayExecution() }
  catch { return Response.json({ error: { message: "Gateway is draining requests for maintenance." } }, { status: 503, headers: { "x-rawroute-combo-terminal": "1" } }) }
  let deferredRelease = false
  try {
    const payload = parsed
    const state = attempt.state && responseState.prepare(attempt.state, responseRouteScope(resolvedModel, attempt.responseStateMember), payload, resolvedModel.upstreamProtocol === "openai-chat")
    if (state instanceof Response) return state
    const preparedBody = state ? new TextEncoder().encode(JSON.stringify(state.upstream)) : body
    const tierProfile = serviceTierProfile(resolvedModel.upstreamProtocol)
    const sessionKey = resolvedModel.promptCacheKey ? sessionPromptCacheScope(request.headers, currentWorkspaceId(), apiKey.id) : undefined
    let preparedProviderRequest
    try { preparedProviderRequest = prepareProviderRequest(preparedBody, resolvedModel, protocol, sessionKey) }
    catch (error) {
      if (error instanceof ProtocolConversionError) return Response.json({ error: { message: error.message, code: "unsupported_protocol_conversion" } }, { status: 400 })
      throw error
    }
    if (state) {
      // The Responses storage flag belongs to RawRoute, even if a route supplies custom defaults.
      state.finalize?.(preparedProviderRequest.payload)
      if (resolvedModel.upstreamProtocol === "openai-responses" || resolvedModel.upstreamProtocol === "openai-chat") preparedProviderRequest.payload.store = false
      else delete preparedProviderRequest.payload.store
      delete preparedProviderRequest.payload.previous_response_id
      preparedProviderRequest.body = new TextEncoder().encode(JSON.stringify(preparedProviderRequest.payload))
    }
    const budgetPayload = preparedProviderRequest.payload
    let budgetState: Awaited<ReturnType<typeof getBudgetRequestState>>
    let reservation: BudgetReservation | undefined
    try {
      const ownerWorkspace = resolvedModel.shared ? await getWorkspace(resolvedModel.shared.ownerWorkspaceId) : undefined
      // A recipient combo exception must never bypass the shared owner policy.
      budgetState = resolvedModel.shared && ownerWorkspace
        ? await runInWorkspace(ownerWorkspace, () => getBudgetRequestState(
            `shared-workspace:${resolvedModel.shared!.consumerWorkspaceId}`,
            resolvedModel.pricingGatewayModelId,
            resolvedModel.providerModelId,
            budgetPayload,
            preparedProviderRequest.body.byteLength,
            protocol,
            undefined,
            tierProfile,
          ))
        : await getBudgetRequestState(
            apiKey.id,
            resolvedModel.pricingGatewayModelId,
            resolvedModel.providerModelId,
            budgetPayload,
            preparedProviderRequest.body.byteLength,
            protocol,
            requestedCombo,
            tierProfile,
          )
    } catch (error) {
      if (error instanceof BudgetModelExcludedError) {
        recordLog("gateway.budget.model.excluded", { apiKeyId: apiKey.id, model: estimate.model }, { level: "warn" })
        return excludedModelResponse(error)
      }
      if (error instanceof BudgetDeniedError) {
        recordLog("gateway.budget.admission.denied", { apiKeyId: apiKey.id, status: error.status, retryAfter: error.retryAfterSeconds }, { level: "warn" })
        return new Response(JSON.stringify({ error: { message: error.message } }), { status: error.status, headers: { "content-type": "application/json", "retry-after": String(error.retryAfterSeconds), ...(!requestedCombo ? { "x-rawroute-combo-terminal": "1" } : {}) } })
      }
      if (error instanceof BudgetPricingUnavailableError) {
        recordLog("gateway.budget.pricing.unavailable", { apiKeyId: apiKey.id, status: error.status, model: estimate.model }, { level: "warn" })
        return new Response(JSON.stringify({ error: { message: error.message } }), { status: error.status, headers: { "content-type": "application/json", ...(!requestedCombo ? { "x-rawroute-combo-terminal": "1" } : {}) } })
      }
      recordLog("gateway.budget.state.unavailable", { error: error instanceof Error ? error.message : "Unknown error" }, { level: "error" })
      return new Response(JSON.stringify({ error: { message: "Budget state is unavailable." } }), { status: 503, headers: { "content-type": "application/json", "x-rawroute-combo-terminal": "1" } })
    }

    // Lazy fallback: serialize only when budget state provides no estimate,
    // preserving the exact JSON.stringify-based 80k affinity threshold.
    const estimatedInput = budgetState.estimatedUsage?.input ?? Math.max(1, Math.ceil(JSON.stringify(parsed).length / 4))
    attempt.estimatedInput = estimatedInput
    retry.setInputTokens(estimatedInput)
    try {
      reservation = await reserveBudgetAdmission(apiKey.id, budgetState.admission, budgetState.usageContext)
    } catch (error) {
      if (error instanceof BudgetDeniedError) {
        recordLog("gateway.budget.admission.denied", { apiKeyId: apiKey.id, status: error.status, retryAfter: error.retryAfterSeconds }, { level: "warn" })
        return new Response(JSON.stringify({ error: { message: error.message } }), {
          status: error.status,
          headers: { "content-type": "application/json", "retry-after": String(error.retryAfterSeconds), ...(!requestedCombo ? { "x-rawroute-combo-terminal": "1" } : {}) },
        })
      }
      recordLog("gateway.shared.budget.state.unavailable", { error: error instanceof Error ? error.message : "Unknown error" }, { level: "error" })
      return new Response(JSON.stringify({ error: { message: "Budget state is unavailable." } }), { status: 503, headers: { "content-type": "application/json", "x-rawroute-combo-terminal": "1" } })
    }

    const startedAtMs = Date.now()
    const startedAt = new Date(startedAtMs).toISOString()
    const requestMetadata: RequestLogMetadata = normalizeRequestLogMetadata({
      requestedServiceTier: resolvedModel.serviceTierOverride ? requestServiceTier(budgetPayload, tierProfile) : attempt ? attempt.requestedServiceTier : requestServiceTier(payload, serviceTierProfile(protocol)),
      sentServiceTier: requestServiceTier(budgetPayload, tierProfile) ?? (resolvedModel.upstream?.codex ? undefined : "auto"),
      reasoningEffort: forwardedReasoningEffort(payload, protocol, budgetPayload, resolvedModel.upstreamProtocol, resolvedModel.reasoningEffort),
      toolCount: requestToolCount(payload),
    })
    recordLog("gateway.request.started", {
      providerId: resolvedModel.providerId, model: resolvedModel.pricingGatewayModelId, upstreamModel: resolvedModel.upstreamModel,
      protocol, upstreamProtocol: resolvedModel.upstreamProtocol, apiKeyId: apiKey.id,
      ...requestMetadata,
      messageCount: requestItemCount(payload, protocol), promptCacheKey: resolvedModel.promptCacheKey,
    })
    let response: Response
    let upstreamUsage: UsageMetrics | undefined
    let streamUsage: ReturnType<typeof collectStreamUsage> | undefined
    const caller = { workspaceId: resolvedModel.shared?.consumerWorkspaceId || currentWorkspaceId(), gatewayKeyId: apiKey.id }
    const dispatchedBefore = retry.count
    type FailedDispatch = { status: number; usage?: UsageMetrics }
    const failedDispatches: FailedDispatch[] = []
    let finalFailure: FailedDispatch | undefined
    const observeFailure = (status: number, usage?: UsageMetrics) => failedDispatches.push({ status, usage })
    const recordIntermediateFailures = async () => {
      if (!failedDispatches.length) return
      const intermediateCount = Math.max(0, retry.count - dispatchedBefore - 1)
      const failures = failedDispatches.slice(0, intermediateCount)
      const firstIndex = attempt.attemptIndex
      attempt.attemptIndex += failures.length
      await Promise.all(failures.map(({ status, usage }, index) => recordGatewayUsageWithRetry({
        routing, apiKeyId: apiKey.id, model: estimate.model, providerModelId: resolvedModel.providerModelId,
        protocol, upstreamProtocol: resolvedModel.upstreamProtocol, authenticatedAt: attempt.authenticatedAt, startedAt, completedAt: new Date().toISOString(),
        status, response: usage, budgetState, shared: resolvedModel.shared, ...requestMetadata, ...attemptMetadata(attempt),
        attemptIndex: firstIndex + index, requestFinal: false,
      }).catch(() => recordLog("gateway.unable.to.persist.usage.event", {}, { level: "warn" }))))
      // If shutdown or cancellation stops rotation before another dispatch,
      // the last actual failure still owns the final attempt and native usage.
      return failedDispatches[intermediateCount]
    }
    try {
      let upstream
      if (resolvedModel.shared) {
        const ownerWorkspace = await getWorkspace(resolvedModel.shared.ownerWorkspaceId)
        if (!ownerWorkspace) throw new Error("Shared model owner is no longer available.")
        upstream = await runInWorkspace(ownerWorkspace, () => proxyToProvider(request, resolvedModel, preparedProviderRequest, protocol, caller, undefined, retry, attempt?.probeKey, observeFailure))
      } else upstream = await proxyToProvider(request, resolvedModel, preparedProviderRequest, protocol, caller, undefined, retry, attempt?.probeKey, observeFailure)
      finalFailure = await recordIntermediateFailures()
      attempt.probe = upstream.probe
      response = upstream.response
      upstreamUsage = upstream.usage
      streamUsage = upstream.streamUsage
    } catch {
      finalFailure = await recordIntermediateFailures()
      await releaseBudgetReservationWithLog(reservation)
      if (retry.count !== dispatchedBefore) {
        const usageInput = { routing, apiKeyId: apiKey.id, model: estimate.model, providerModelId: resolvedModel.providerModelId, protocol, upstreamProtocol: resolvedModel.upstreamProtocol, authenticatedAt: attempt.authenticatedAt, startedAt, status: finalFailure?.status ?? 502, response: finalFailure?.usage, budgetState, shared: resolvedModel.shared, ...requestMetadata, ...attemptMetadata(attempt), requestFinal: true }
        attempt.pending = usageInput
      }
      if (request.signal.aborted) throw request.signal.reason
      recordLog("gateway.upstream.request.failed", { providerId: resolvedModel.providerId, model: resolvedModel.pricingGatewayModelId, status: 502 }, { level: "error" })
      return new Response(JSON.stringify({ error: { message: "Upstream request failed." } }), { status: 502, headers: { "content-type": "application/json", "x-rawroute-combo-terminal": "1" } })
    }
    if (response.ok && response.body && response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
      const headers = responseHeaders(response.headers)
      if (state) headers.set("cache-control", "no-store")
      if (state?.output) headers.delete("etag")
      const trackedResponse = new Response(state?.output ? state.output.stream(response.body) : response.body, { status: response.status, statusText: response.statusText, headers })
      const attemptCount = retry.count
      deferredRelease = true
      void trackBackgroundTask((async () => {
        try {
          const collected = streamUsage ? await streamUsage : { usage: undefined, completedNormally: false, terminalEventSeen: false, firstByteAt: undefined }
          const streamStatus = collected.completedNormally ? response.status : 502
          if (collected.completedNormally && collected.terminalEventSeen) {
            attempt.completedNormally = true
            recordComboAffinitySuccess(attempt, collected.usage)
          }
          await recordGatewayUsageWithRetry({ routing, apiKeyId: apiKey.id, model: estimate.model, providerModelId: resolvedModel.providerModelId, protocol, upstreamProtocol: resolvedModel.upstreamProtocol, authenticatedAt: attempt.authenticatedAt, startedAt, status: streamStatus, response: collected.usage, budgetState, shared: resolvedModel.shared, ...requestMetadata, ...attemptMetadata(attempt, response) })
            .catch((recordingError) => recordLog("gateway.unable.to.persist.usage.event", { error: recordingError instanceof Error ? recordingError.message : "Unknown error" }, { level: "warn" }))
          const details = { status: streamStatus, terminalEvent: collected.terminalEventSeen, usageKnown: collected.usage !== undefined }
          recordLog(streamStatus < 400 ? "gateway.request.completed" : "gateway.request.failed", {
            ...details, ...completionDetails(Date.now() - startedAtMs, collected.firstByteAt === undefined ? undefined : collected.firstByteAt - startedAtMs, collected.usage), streaming: true,
            ...(streamStatus < 400 ? { attempt: attemptCount } : {}),
          }, { level: streamStatus < 400 ? "info" : "warn" })
        } catch (recordingError) {
          recordLog("gateway.unable.to.calculate.usage.event", { error: recordingError instanceof Error ? recordingError.message : "Unknown error" }, { level: "warn" })
        } finally {
          await releaseBudgetReservationWithLog(reservation)
          releaseExecution?.()
        }
      })())
      return trackedResponse
    }
    const responseBody = new Uint8Array(await response.arrayBuffer())
    if (retry.count === dispatchedBefore) {
      await releaseBudgetReservationWithLog(reservation)
      return new Response(responseBody, { status: response.status, statusText: response.statusText, headers: responseHeaders(response.headers) })
    }
    // Client converters can synthesize zero counters. Only native provider usage can settle a request.
    const usage = finalFailure?.usage ?? upstreamUsage
    const completedPayload = response.ok ? decodePayload(responseBody) : undefined
    attempt.completedNormally = completedJsonNormally(completedPayload)
    attempt.completedUsage = attempt.completedNormally ? upstreamUsage : undefined
    const usageInput = { routing, apiKeyId: apiKey.id, model: estimate.model, providerModelId: resolvedModel.providerModelId, protocol, upstreamProtocol: resolvedModel.upstreamProtocol, authenticatedAt: attempt.authenticatedAt, startedAt, completedAt: new Date().toISOString(), status: finalFailure?.status ?? response.status, response: usage, budgetState, shared: resolvedModel.shared, ...requestMetadata, ...attemptMetadata(attempt, response) }
    attempt.pending = usageInput
    if (response.ok) recordLog("gateway.request.completed", { status: response.status, ...completionDetails(Date.now() - startedAtMs, undefined, usage), streaming: false, attempt: retry.count })
    else {
      const failure = await upstreamFailure(new Response(responseBody, { status: response.status, statusText: response.statusText, headers: responseHeaders(response.headers) }))
      const delay = retryAfterMs(response.headers, Date.now())
      recordLog("gateway.request.failed", { status: response.status, durationMs: Date.now() - startedAtMs, providerId: resolvedModel.providerId, model: resolvedModel.pricingGatewayModelId, source: "provider", errorCode: failure.errorCode || "unknown", retryAfter: delay === undefined ? undefined : Math.ceil(delay / 1_000) }, { level: "warn" })
    }
    await releaseBudgetReservationWithLog(reservation)
    if (attempt?.probe?.isAdmissible && !attempt.probe.isAdmissible()) {
      attempt.probe = undefined
      attempt.resumeMember = true
    }
    const headers = responseHeaders(response.headers)
    const storedResponse = response.ok && state?.output && headers.get("content-type")?.toLowerCase().includes("json") ? state.output.json(responseBody) : responseBody
    if (state) headers.set("cache-control", "no-store")
    if (storedResponse !== responseBody) headers.delete("etag")
    return new Response(storedResponse, { status: response.status, statusText: response.statusText, headers })
  } finally { if (!deferredRelease) releaseExecution?.() }
}

type GatewayUsageRecordingInput = {
  routing: NonNullable<UsageEvent["routing"]>
  requestedServiceTier?: string
  sentServiceTier?: string
  requestId?: string
  requestedModel?: string
  attemptIndex?: number
  requestFinal?: boolean
  apiKeyId: string
  model: string
  authenticatedAt: string
  providerModelId?: string
  protocol: Protocol
  upstreamProtocol: Protocol
  startedAt: string
  completedAt?: string
  status: number
  response: UsageMetrics | undefined
  reasoningEffort?: RequestLogMetadata["reasoningEffort"]
  toolCount?: number
  budgetState: Awaited<ReturnType<typeof getBudgetRequestState>>
  id?: string
  shared?: ResolvedGatewayModel["shared"]
}

export function sharedUsageEventCopies(event: UsageEvent, shared: NonNullable<ResolvedGatewayModel["shared"]>) {
  const consumerEvent: UsageEvent = {
    ...event,
    id: `${event.id}-consumer`,
    costMicros: 0,
    pricingConfidence: event.pricingConfidence === "unpriced" ? "unpriced" : "exact",
    costSource: undefined,
    pricingModelId: undefined,
    pricingVersionId: undefined,
    pricingContextTier: undefined,
    sharedUsage: { shareId: shared.id, role: "consumer", peerWorkspaceId: shared.ownerWorkspaceId, peerWorkspaceName: shared.ownerWorkspaceName, sourceGatewayModelId: shared.sourceGatewayModelId },
  }
  const ownerEvent: UsageEvent = {
    ...event,
    id: `${event.id}-owner`,
    gatewayKeyId: `shared-workspace:${shared.consumerWorkspaceId}`,
    gatewayModelId: shared.sourceGatewayModelId,
    sharedUsage: { shareId: shared.id, role: "owner", peerWorkspaceId: shared.consumerWorkspaceId, peerWorkspaceName: shared.consumerWorkspaceName, sourceGatewayModelId: shared.sourceGatewayModelId },
  }
  return { consumerEvent, ownerEvent }
}

async function recordGatewayUsageWithRetry(input: GatewayUsageRecordingInput) {
  const id = input.id || crypto.randomUUID()
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await recordGatewayUsage({ ...input, id })
    } catch (error) {
      lastError = error
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)))
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Usage recording failed.")
}

async function recordGatewayUsage(input: GatewayUsageRecordingInput) {
  const shouldSettleEstimate = input.status >= 200 && input.status < 300
  const event = await createGatewayUsageEvent({
    id: input.id,
    requestId: input.requestId,
    requestedModel: input.requestedModel,
    routing: input.routing,
    attemptIndex: input.attemptIndex,
    requestFinal: input.requestFinal,
    requestedServiceTier: input.requestedServiceTier,
    sentServiceTier: input.sentServiceTier,
    gatewayKeyId: input.apiKeyId,
    authenticatedAt: input.authenticatedAt,
    gatewayModelId: input.model,
    providerModelId: input.providerModelId,
    protocol: input.protocol,
    upstreamProtocol: input.upstreamProtocol,
    startedAt: input.startedAt,
    status: input.status,
    durationMs: Math.max(0, (input.completedAt ? Date.parse(input.completedAt) : Date.now()) - Date.parse(input.startedAt)),
    requestBodyBytes: input.budgetState.requestBodyBytes,
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(input.toolCount !== undefined ? { toolCount: input.toolCount } : {}),
    metrics: input.response,
    estimatedUsage: shouldSettleEstimate ? input.budgetState.estimatedUsage : undefined,
    // This estimate is only a settlement fallback when the provider omits
    // usage metadata. It is never used for admission control, and it must not
    // become the historical bill when actual usage is available.
    assumedCostMicros: shouldSettleEstimate
      ? input.budgetState.estimatedCostMicros
      : undefined,
    assumedCostSource: shouldSettleEstimate && input.budgetState.estimatedCostMicros !== undefined
      ? input.budgetState.estimatedCostSource === "payload-calibrated"
        ? "payload-calibrated"
        : input.budgetState.estimatedCostSource === "empirical" ? "empirical" : "reservation"
      : undefined,
    predictionMethod: shouldSettleEstimate ? input.budgetState.predictionMethod : undefined,
    predictionSampleCount: shouldSettleEstimate ? input.budgetState.predictionSampleCount : undefined,
  }, input.shared ? input.budgetState.pricing || null : input.budgetState.pricing)
  if (input.completedAt) event.completedAt = input.completedAt
  if (!input.shared) {
    await recordUsageEvent(event, input.budgetState.usageContext)
    return
  }
  const shared = input.shared
  const { consumerEvent, ownerEvent } = sharedUsageEventCopies(event, shared)
  await recordUsageEvent(consumerEvent, null)
  const ownerWorkspace = await getWorkspace(shared.ownerWorkspaceId)
  if (ownerWorkspace) await runInWorkspace(ownerWorkspace, () => recordUsageEvent(ownerEvent, input.budgetState.usageContext))
}

export { GatewayModelResolutionError } from "./model-resolution"
export type { ResolvedGatewayModel } from "./model-resolution"
export { collectStreamUsage, isTerminalStreamEvent } from "./stream-usage"
