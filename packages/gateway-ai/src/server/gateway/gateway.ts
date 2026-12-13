import { admitGatewayExecution, gatewayDrainSignal } from "./admission"
import { authenticateProxyKey } from "../auth"
import { assertUnlimitedModelsAllowed, BudgetDeniedError, BudgetModelExcludedError, BudgetPricingUnavailableError, createGatewayUsageEvent, getBudgetRequestState, recordUsageEvent, releaseBudgetReservation, reserveBudgetAdmission, type BudgetReservation } from "../analytics"
import { scheduleCodexModelRefresh } from "../codex/model-refresh"
import { trackBackgroundTask } from "@rawroute/platform/server/background-tasks"
import { catalogModels } from "../../contracts/catalog"
import { applyComboMemberPolicy, comboMembers, normalizeModelDefaultPayload, normalizeComboCustomPayload } from "../../contracts/combo-reasoning"
import { extractRequestReasoningEffort, normalizeRequestLogMetadata, type RequestLogMetadata } from "../request-log-metadata"
import { recordLog } from "../logging"
import { extractUsageMetrics, type UsageMetrics } from "../usage-metrics"
import { listAliases, listCombos, listModels, listProviders } from "../store"
import type { ComboMember, Protocol, UsageEvent } from "../../contracts/domain"
import { currentWorkspaceId, runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { runWithGatewayAuditIdentity } from "@rawroute/observability/server/audit-context"

import { listSharedModelsForRecipient } from "../model-shares"
import { getWorkspace } from "@rawroute/platform/server/runtime"
import { upstreamFailure } from "../upstream-failure"
import { GatewayModelResolutionError, resolveGatewayModel } from "./model-resolution"
import type { ResolvedGatewayModel } from "./model-resolution"
import { collectStreamUsage } from "./stream-usage"
import { withSessionPromptCacheKey } from "./prompt-cache"
import { gatewayMemberTargetKeys, prepareProviderRequest, ProtocolConversionError, proxyToProvider, responseHeaders } from "./transport"
import { applyServiceTierOverride, requestServiceTier, serviceTierProfile } from "../../contracts/service-tier"
import { classifyUpstreamFailure, GatewayRetry, type GatewayRetryOptions } from "./retry"

let retryOptionsForTests: GatewayRetryOptions | undefined
export function setGatewayRetryOptionsForTests(options?: GatewayRetryOptions) {
  retryOptionsForTests = options
}

function estimateRequest(body: unknown) {
  const value = body && typeof body === "object" ? body as Record<string, unknown> : {}
  const serialized = JSON.stringify(body || "")
  const inputTokens = Math.max(1, Math.ceil(serialized.length / 4))
  const outputValue = value.max_output_tokens ?? value.max_completion_tokens ?? value.max_tokens
  const outputTokens = typeof outputValue === "number" && Number.isFinite(outputValue) && outputValue > 0 ? Math.floor(outputValue) : 4_096
  const model = typeof value.model === "string" ? value.model : "unknown"
  return { model, inputTokens, outputTokens }
}

function objectValue(value: unknown) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function arrayLength(value: unknown) {
  return Array.isArray(value) ? value.length : 0
}

function requestItemCount(payload: Record<string, unknown>, protocol: Protocol) {
  const keys = protocol === "openai-responses" ? ["input", "messages"] : ["messages", "input", "contents"]
  for (const key of keys) {
    const value = payload[key]
    if (Array.isArray(value)) return value.length
  }
  return protocol === "openai-responses" && typeof payload.input === "string" ? 1 : 0
}

function requestToolCount(payload: Record<string, unknown>) {
  // Preserve console-log precedence: direct declarations, then request and extra_body wrappers.
  // A zero is recorded only when one of those fields was explicitly an array.
  const directCounts = [payload.tools, payload.functions]
    .filter(Array.isArray)
    .map(arrayLength)
  const directCount = Math.max(0, ...directCounts)
  if (directCount) return directCount
  let toolsDeclared = directCounts.length > 0
  for (const key of ["request", "extra_body"]) {
    const nested = objectValue(payload[key])
    if (!nested) continue
    const nestedCounts = [nested.tools, nested.functions].filter(Array.isArray).map(arrayLength)
    toolsDeclared ||= nestedCounts.length > 0
    const nestedCount = Math.max(0, ...nestedCounts)
    if (nestedCount) return nestedCount
  }
  return toolsDeclared ? 0 : undefined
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

function actualResponseUsage(body: Uint8Array, contentType: string | null, profile: "openai" | "anthropic") {
  if (!contentType?.toLowerCase().includes("json")) return undefined
  let payload: Record<string, unknown> | undefined
  try { payload = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown> } catch { return undefined }
  return payload ? extractUsageMetrics(payload, profile) : undefined
}

export interface ComboMemberTestResult {
  modelId: string
  status: "verified" | "unverified" | "invalid"
  httpStatus?: number
  message: string
  latencyMs: number
}

function validationMessage(value: string) {
  try {
    const parsed = JSON.parse(value) as { error?: { message?: string }; message?: string }
    return parsed.error?.message || parsed.message || value
  } catch {
    return value
  }
}

export async function testComboMemberPolicy(member: ComboMember, modelDraft=false): Promise<ComboMemberTestResult> {
  const started = Date.now()
  let customPayload: Record<string, unknown> | undefined
  try { customPayload = (modelDraft ? normalizeModelDefaultPayload : normalizeComboCustomPayload)(member.customPayload) }
  catch (error) { return { modelId: member.modelId, status: "invalid", message: error instanceof Error ? error.message : "Custom payload is invalid.", latencyMs: 0 } }

  try {
    const resolved = await resolveGatewayModel(member.modelId, member.sharedModelId)

    const testCustomPayload = customPayload ? structuredClone(customPayload) : undefined
    if (testCustomPayload) for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens", "n"]) delete testCustomPayload[key]
    const probe = { model: member.modelId, messages: [{ role: "user", content: "Reply with OK." }], max_completion_tokens: 8, stream: true }
    const applied = applyComboMemberPolicy(probe, { ...member, customPayload: modelDraft ? undefined : testCustomPayload }, resolved.requestDefaults?.serviceTier)
    const payload = { ...applied.payload, model: member.modelId, messages: probe.messages, max_completion_tokens: 8, stream: true }
    const body = new TextEncoder().encode(JSON.stringify(payload))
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
    const message = validationMessage(responseText) || `Upstream returned ${response.status}.`
    const invalid = response.status === 400 || response.status === 404 || response.status === 422
    return { modelId: member.modelId, status: invalid ? "invalid" : "unverified", httpStatus: response.status, message, latencyMs: Date.now() - started }
  } catch (error) {
    return { modelId: member.modelId, status: "unverified", message: error instanceof Error ? error.message : "Unable to reach the upstream.", latencyMs: Date.now() - started }
  }
}

async function canonicalModelsResponse() {
  scheduleCodexModelRefresh()
  const [models, providers, aliases, combos, sharedModels] = await Promise.all([listModels(), listProviders(), listAliases(), listCombos(), listSharedModelsForRecipient()])
  return Response.json({ object: "list", data: catalogModels(providers, models, aliases, combos, sharedModels) }, { headers: { "cache-control": "no-store" } })
}

export async function proxyGatewayRequest(request: Request, path = new URL(request.url).pathname) {
  const authenticated = await authenticateProxyKey(request)
  if (!authenticated) {
    recordLog("gateway.authentication.rejected", { protocol: protocolForLogPath(path) }, { level: "warn" })
    return new Response(JSON.stringify({ error: { message: "Invalid gateway API key." } }), { status: 401, headers: { "content-type": "application/json" } })
  }
  return runWithGatewayAuditIdentity(authenticated.apiKey.id, () => runInWorkspace(authenticated.workspace, () => proxyGatewayRequestInWorkspace(request, path, authenticated.apiKey)))
    .then(normalizeRoutingFailure)
    .then(responseWithoutComboHeaders)
}

async function releaseBudgetReservationWithLog(reservation: BudgetReservation | undefined) {
  try {
    await releaseBudgetReservation(reservation)
  } catch (error) {
    recordLog("gateway.unable.to.release.routing.lease", { error: error instanceof Error ? error.message : "Unknown error" }, { level: "warn" })
  }
}

function responseWithoutComboHeaders(response: Response, keepQuotaFailure = false) {
  const headers = responseHeaders(response.headers)
  headers.delete("x-rawroute-combo-terminal")
  headers.delete("x-rawroute-combo-member-unavailable")
  headers.delete("x-rawroute-retry-deadline")
  headers.delete("x-rawroute-no-dispatch")
  if (!keepQuotaFailure) headers.delete("x-rawroute-quota-failure")
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

function excludedModelResponse(error: BudgetModelExcludedError, comboMember = false) {
  return Response.json({ error: { message: error.message, code: error.code } }, {
    status: error.status,
    headers: comboMember ? { "x-rawroute-combo-member-unavailable": "1" } : undefined,
  })
}

function routingErrorCode(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.code === "string") return record.code.trim().toLowerCase()
  const nested = routingErrorCode(record.error)
  if (nested) return nested
  if (typeof record.type === "string") return record.type.trim().toLowerCase()
  return undefined
}

function routingErrorMessage(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ""
  const record = value as Record<string, unknown>
  const own = typeof record.message === "string" ? record.message : ""
  return `${own} ${routingErrorMessage(record.error)}`.trim()
}

function confirmedLimitError(code: string | undefined, message: string) {
  const normalizedCode = code?.replace(/[-:]/g, "_") || ""
  if (["usage_limit_reached", "insufficient_quota", "quota_exceeded", "rate_limit_exceeded", "rate_limit_error", "too_many_requests", "requests_per_minute_exceeded"].includes(normalizedCode)) return true
  return ["quota exceeded", "quota exhausted", "insufficient quota", "rate limit exceeded", "requests per minute", "request per minute", "too many requests", "weekly budget exceeded"].some((phrase) => message.includes(phrase)) || /^(?:your )?usage limit reached(?:[.!?]|$)/.test(message)
}

export async function normalizeRoutingFailure(response: Response) {
  const headers = responseHeaders(response.headers)
  if (response.status !== 429) {
    // Retry-After on a server/auth/routing failure makes coding clients treat a
    // recoverable provider error as quota exhaustion and can stall for hours.
    if (!headers.has("retry-after")) return response
    headers.delete("retry-after")
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }

  const body = new Uint8Array(await response.arrayBuffer())
  const payload = response.headers.get("content-type")?.toLowerCase().includes("json")
    ? (() => { try { return JSON.parse(new TextDecoder().decode(body)) as unknown } catch { return undefined } })()
    : undefined
  const code = routingErrorCode(payload)
  const message = routingErrorMessage(payload).toLowerCase()
  const syntheticCooldownCodes = new Set(["model_cooldown", "codex_cooldown", "combo_cooldown", "combo_rate_limited"])
  const syntheticCooldown = Boolean(code && syntheticCooldownCodes.has(code)) || message.includes("cooldown is still active") || message.includes("credentials for model") && message.includes("cooling down")
  const localProviderRpmLimit = code === "provider_credential_rpm_limit"
  const localProviderConcurrencyLimit = code === "provider_credential_concurrency_limit"
  const quotaFailure = response.headers.get("x-rawroute-quota-failure") === "1" || classifyUpstreamFailure(response.status, body) === "quota"
  const confirmedLimit = response.headers.get("x-rawroute-combo-terminal") === "1" || localProviderRpmLimit || localProviderConcurrencyLimit || quotaFailure || confirmedLimitError(code, message)
  if (!syntheticCooldown && confirmedLimit) return new Response(body, { status: response.status, statusText: response.statusText, headers })

  headers.delete("retry-after")
  headers.set("content-type", "application/json")
  return Response.json({ error: { code: "upstream_unavailable", message: "Upstream routing is temporarily unavailable." } }, { status: 503, headers })
}

export async function proxyGatewayRequestInWorkspace(request: Request, path: string, apiKey: { id: string; name?: string }) {
  const isInference = request.method === "POST" && supportedInferencePath(path)
  if (!isInference) return proxyGatewaySingleRequest(request, path, apiKey)
  let release: () => void
  try { release = admitGatewayExecution() }
  catch { return Response.json({ error: { message: "Gateway is draining requests for maintenance." } }, { status: 503 }) }
  try { return await routeGatewayInference(request, path, apiKey) }
  finally { release() }
}

async function routeGatewayInference(request: Request, path: string, apiKey: { id: string; name?: string }) {
  const rawBody = new Uint8Array(await request.clone().arrayBuffer())
  let payload: Record<string, unknown> | undefined
  try {
    const parsed = JSON.parse(new TextDecoder().decode(rawBody)) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>
  } catch {}
  const requestedModel = typeof payload?.model === "string" ? payload.model.trim() : ""
  const protocol = protocolForPath(path)!
  const attempt: RequestAttempt = { requestId: crypto.randomUUID(), requestedModel: typeof payload?.model === "string" ? payload.model : undefined, requestedServiceTier: requestServiceTier(payload || {}, serviceTierProfile(protocol)), attemptIndex: 0, last: true }
  const retry = new GatewayRetry({ ...retryOptionsForTests, inputTokens: estimateRequest(payload).inputTokens })
  const retrySignal = AbortSignal.any([request.signal, gatewayDrainSignal()])
  if (!requestedModel) return proxyGatewaySingleRequest(request, path, apiKey, undefined, undefined, attempt, retry)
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
      try { response = await proxyGatewaySingleRequest(request, path, apiKey, undefined, undefined, current, retry) }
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
      if (response.ok || response.headers.get("x-rawroute-combo-terminal") === "1" || gatewayDrainSignal().aborted) { if (previousAttempt) await flushAttempt(previousAttempt, !response.ok || recordedCurrent); return response }
      const noDispatch = response.headers.get("x-rawroute-no-dispatch") === "1" && retry.count === before
      if (noDispatch) {
        const previous = retry.previousFailure()
        if (previous) response = previous
      }
      if (current.resumeMember && !gatewayDrainSignal().aborted && retry.count < 24) {
        await response.body?.cancel().catch(() => undefined)
        continue
      }
      if (current.probe) {
        const offered = current.probe
        const waited = await retry.waitForProbe(offered.key, retrySignal, offered.memberKeys).catch(async (error: unknown) => {
          if (request.signal.aborted) { if (previousAttempt) await flushAttempt(previousAttempt, true); throw error }
          return false
        })
        if (waited) {
          probeKey = offered.key
          await response.body?.cancel().catch(() => undefined)
          continue
        }
        if (!gatewayDrainSignal().aborted && retry.count < 24) {
          await response.body?.cancel().catch(() => undefined)
          continue
        }
      }
      if (retry.round > 0 && retry.count === before && !noDispatch) retry.retireReady(ready)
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
  let attemptIndex = 0
  let probeKey: string | undefined
  do {
  const roundDispatches = retry.count
  const ready = retry.readyTargets()
  for (let memberIndex = 0; memberIndex < members.length; memberIndex++) {
    const member = members[memberIndex]!
    if (!retry.useMember(memberIndex)) continue
    const memberModelId = member.modelId
    if (request.signal.aborted) { if (lastAttempt) await flushAttempt(lastAttempt, true); throw request.signal.reason }
    if (gatewayDrainSignal().aborted) break
    const resolved = await resolveGatewayModel(memberModelId, member.sharedModelId).catch(() => undefined)
    if (member.sharedModelId && !resolved) continue
    let memberPayload = payload
    let reasoningEffort: string | undefined
    let reasoningPolicy: boolean | undefined
    let serviceTierOverride: string | undefined
    let customPayload: Record<string, unknown> | undefined
    try {
      const applied = applyComboMemberPolicy(payload!, member, resolved?.requestDefaults?.serviceTier)
      memberPayload = applied.payload
      reasoningEffort = applied.effort
      reasoningPolicy = applied.reasoningPolicy
      serviceTierOverride = applied.serviceTierOverride
      customPayload = applied.customPayload
    } catch (error) {
      recordLog("gateway.combo.member.policy.is.invalid", { comboId: combo.id, memberModelId, error: error instanceof Error ? error.message : "Unknown error" }, { level: "warn" })
      continue
    }
    const memberRequest = new Request(request.url, {
      method: request.method,
      headers: new Headers(request.headers),
      body: JSON.stringify({ ...memberPayload, model: memberModelId }),
      signal: request.signal,
    })
    const dispatchesBefore = retry.count
    const memberAttempt: RequestAttempt = { ...attempt, attemptIndex, last: false, probeKey }
    probeKey = undefined
    let response: Response
    try { response = await normalizeRoutingFailure(await proxyGatewaySingleRequest(memberRequest, path, apiKey, resolved ? { ...resolved, reasoningEffort, reasoningPolicy, serviceTierOverride, customPayload } : undefined, requestedModel, memberAttempt, retry)) }
    catch (error) {
      if (lastAttempt) await flushAttempt(lastAttempt, !memberAttempt.pending)
      await flushAttempt(memberAttempt, true)
      throw error
    }
    retry.rememberMember(memberIndex)
    if (memberAttempt.pending) attemptIndex = memberAttempt.attemptIndex + 1
    if (response.ok || response.headers.get("x-rawroute-combo-terminal") === "1") {
      if (lastAttempt) await flushAttempt(lastAttempt, !memberAttempt.pending && !response.ok)
      await flushAttempt(memberAttempt, true)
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
    if (memberAttempt.resumeMember && !gatewayDrainSignal().aborted && retry.count < 24) {
      memberIndex--
      continue
    }
    if (memberAttempt.probe) {
      const offer = memberAttempt.probe
      const alternatives = [...offer.memberKeys]
      if (!retry.isPinned) {
        const otherModels = await Promise.all(members.map((other, otherIndex) =>
          otherIndex === memberIndex || !retry.useMember(otherIndex)
            ? undefined
            : resolveGatewayModel(other.modelId, other.sharedModelId).catch(() => undefined)))
        for (const otherResolved of otherModels) if (otherResolved) alternatives.push(...gatewayMemberTargetKeys(otherResolved, retry))
      }
      const waited = await retry.waitForProbe(offer.key, retrySignal, [...new Set(alternatives)]).catch(async (error: unknown) => {
        if (request.signal.aborted) { if (lastAttempt) await flushAttempt(lastAttempt, true); throw error }
        return false
      })
      if (waited || !gatewayDrainSignal().aborted && retry.count < 24) {
        if (waited) probeKey = offer.key
        memberIndex--
        continue
      }
    }
    recordLog("gateway.combo.member.failed.trying.next", { comboId: combo.id, memberModelId, status: response.status }, { level: "warn" })
    if (retry.isPinned) break
  }
  if (retry.round > 0 && retry.count === roundDispatches) retry.retireUnadmittedReady(ready)
  } while (!gatewayDrainSignal().aborted && await retry.nextRound(retrySignal).catch(async (error: unknown) => { if (request.signal.aborted) { if (lastAttempt) await flushAttempt(lastAttempt, true); throw error }; return false }))
  if (lastAttempt) await flushAttempt(lastAttempt, true)
  if (!gatewayDrainSignal().aborted) recordLog("gateway.retry.stopped", { reason: retry.stopReason() })
  return responseWithoutComboHeaders(lastResponse || new Response(JSON.stringify({ error: { message: "No combo models are available." } }), { status: 503, headers: { "content-type": "application/json" } }), true)
}

type RequestAttempt = { routeName?: string; requestId: string; requestedModel?: string; requestedServiceTier?: string; attemptIndex: number; last: boolean; pending?: GatewayUsageRecordingInput; probe?: { key: string; memberKeys: string[]; isAdmissible?: () => boolean }; probeKey?: string; resumeMember?: boolean }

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

async function proxyGatewaySingleRequest(request: Request, path: string, apiKey: { id: string; name?: string }, preResolved?: ResolvedGatewayModel, requestedCombo?: string, attempt?: RequestAttempt, retry?: GatewayRetry) {
  const isInference = request.method === "POST" && supportedInferencePath(path)
  if (!isInference) {
    if (request.method === "GET" && supportedCatalogPath(path)) {
      const response = await canonicalModelsResponse()
      recordLog("gateway.catalog.served", { apiKeyId: apiKey.id, status: response.status, protocol: "catalog" })
      return response
    }
    return Response.json({ error: { message: "This gateway route is not supported." } }, { status: 404 })
  }

  const body = new Uint8Array(await request.clone().arrayBuffer())
  let parsed: unknown
  try { parsed = JSON.parse(new TextDecoder().decode(body)) } catch { parsed = {} }
  const estimate = estimateRequest(parsed)
  const protocol = protocolForPath(path)!
  let resolvedModel: ResolvedGatewayModel
  try {
    resolvedModel = preResolved || await resolveGatewayModel(estimate.model)
  } catch (error) {
    const resolution = error instanceof GatewayModelResolutionError
      ? error
      : new GatewayModelResolutionError("Model resolver is unavailable.", 503, "model_resolver_unavailable")
    recordLog("gateway.model.resolution.failed", { model: estimate.model, errorCode: resolution.code, status: resolution.status }, { level: resolution.status === 400 ? "warn" : "error" })
    return new Response(JSON.stringify({ error: { message: resolution.message, code: resolution.code } }), {
      status: resolution.status,
      headers: {
        "content-type": "application/json",
        ...(resolution.code === "model_not_found" ? { "x-rawroute-combo-member-unavailable": "1" } : {}),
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
    const payload = objectValue(parsed) || {}
    const tierProfile = serviceTierProfile(resolvedModel.upstreamProtocol)
    const clientBody = body
    let preparedProviderRequest
    try { preparedProviderRequest = prepareProviderRequest(clientBody, resolvedModel, protocol) }
    catch (error) {
      if (error instanceof ProtocolConversionError) return Response.json({ error: { message: error.message, code: "unsupported_protocol_conversion" } }, { status: 400 })
      throw error
    }
    let forwardedBody = preparedProviderRequest.body
    if (resolvedModel.promptCacheKey && protocol !== "anthropic-messages" && !Object.hasOwn(payload, "prompt_cache_key")) {
      const providerPayload = objectValue(JSON.parse(new TextDecoder().decode(forwardedBody))) || {}
      const cachedPayload = withSessionPromptCacheKey(providerPayload, request.headers, currentWorkspaceId(), apiKey.id)
      if (cachedPayload !== providerPayload) {
        forwardedBody = new TextEncoder().encode(JSON.stringify(cachedPayload))
        preparedProviderRequest = { ...preparedProviderRequest, body: forwardedBody }
      }
    }
    const forwardedPayload = objectValue(JSON.parse(new TextDecoder().decode(forwardedBody))) || payload
    const budgetPayload = applyServiceTierOverride(forwardedPayload, resolvedModel.serviceTierOverride, resolvedModel.upstreamProtocol)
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
            new TextEncoder().encode(JSON.stringify(budgetPayload)).byteLength,
            protocol,
            undefined,
            tierProfile,
          ))
        : await getBudgetRequestState(
            apiKey.id,
            resolvedModel.pricingGatewayModelId,
            resolvedModel.providerModelId,
            budgetPayload,
            new TextEncoder().encode(JSON.stringify(budgetPayload)).byteLength,
            protocol,
            requestedCombo,
            tierProfile,
          )
    } catch (error) {
      if (error instanceof BudgetModelExcludedError) {
        recordLog("gateway.budget.model.excluded", { apiKeyId: apiKey.id, model: estimate.model }, { level: "warn" })
        return excludedModelResponse(error, true)
      }
      if (error instanceof BudgetDeniedError) {
        recordLog("gateway.budget.admission.denied", { apiKeyId: apiKey.id, status: error.status, retryAfter: error.retryAfterSeconds }, { level: "warn" })
        return new Response(JSON.stringify({ error: { message: error.message } }), { status: error.status, headers: { "content-type": "application/json", "retry-after": String(error.retryAfterSeconds), ...(requestedCombo ? { "x-rawroute-combo-member-unavailable": "1" } : { "x-rawroute-combo-terminal": "1" }) } })
      }
      if (error instanceof BudgetPricingUnavailableError) {
        recordLog("gateway.budget.pricing.unavailable", { apiKeyId: apiKey.id, status: error.status, model: estimate.model }, { level: "warn" })
        return new Response(JSON.stringify({ error: { message: error.message } }), { status: error.status, headers: { "content-type": "application/json", ...(requestedCombo ? { "x-rawroute-combo-member-unavailable": "1" } : { "x-rawroute-combo-terminal": "1" }) } })
      }
      recordLog("gateway.budget.state.unavailable", { error: error instanceof Error ? error.message : "Unknown error" }, { level: "error" })
      return new Response(JSON.stringify({ error: { message: "Budget state is unavailable." } }), { status: 503, headers: { "content-type": "application/json", "x-rawroute-combo-terminal": "1" } })
    }

    retry?.setInputTokens(budgetState.estimatedUsage?.input ?? estimate.inputTokens)
    try {
      reservation = await reserveBudgetAdmission(apiKey.id, budgetState.admission, budgetState.usageContext)
    } catch (error) {
      if (error instanceof BudgetDeniedError) {
        recordLog("gateway.budget.admission.denied", { apiKeyId: apiKey.id, status: error.status, retryAfter: error.retryAfterSeconds }, { level: "warn" })
        return new Response(JSON.stringify({ error: { message: error.message } }), {
          status: error.status,
          headers: { "content-type": "application/json", "retry-after": String(error.retryAfterSeconds), ...(requestedCombo ? { "x-rawroute-combo-member-unavailable": "1" } : { "x-rawroute-combo-terminal": "1" }) },
        })
      }
      recordLog("gateway.shared.budget.state.unavailable", { error: error instanceof Error ? error.message : "Unknown error" }, { level: "error" })
      return new Response(JSON.stringify({ error: { message: "Budget state is unavailable." } }), { status: 503, headers: { "content-type": "application/json", "x-rawroute-combo-terminal": "1" } })
    }

    const startedAtMs = Date.now()
    const startedAt = new Date(startedAtMs).toISOString()
    const requestMetadata: RequestLogMetadata = normalizeRequestLogMetadata({
      requestedServiceTier: resolvedModel.serviceTierOverride ? requestServiceTier(budgetPayload, tierProfile) : attempt ? attempt.requestedServiceTier : requestServiceTier(payload, serviceTierProfile(protocol)),
      sentServiceTier: requestServiceTier(budgetPayload, tierProfile) || "auto",
      reasoningEffort: resolvedModel.reasoningEffort !== undefined
        ? resolvedModel.reasoningEffort
        : extractRequestReasoningEffort(payload, protocol),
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
    const dispatchedBefore = retry?.count
    const intermediateFailures: number[] = []
    const recordIntermediateFailures = async () => {
      if (!retry || !attempt || dispatchedBefore === undefined) return
      const intermediateCount = Math.max(0, retry.count - dispatchedBefore - 1)
      for (const status of intermediateFailures.slice(0, intermediateCount)) {
        await recordGatewayUsageWithRetry({ routing, apiKeyId: apiKey.id, model: estimate.model, providerModelId: resolvedModel.providerModelId, protocol, upstreamProtocol: resolvedModel.upstreamProtocol, startedAt, completedAt: new Date().toISOString(), status, response: undefined, budgetState, shared: resolvedModel.shared, ...requestMetadata, ...attemptMetadata(attempt), requestFinal: false }).catch(() => recordLog("gateway.unable.to.persist.usage.event", {}, { level: "warn" }))
        attempt.attemptIndex++
      }
    }
    try {
      let upstream
      if (resolvedModel.shared) {
        const ownerWorkspace = await getWorkspace(resolvedModel.shared.ownerWorkspaceId)
        if (!ownerWorkspace) throw new Error("Shared model owner is no longer available.")
        upstream = await runInWorkspace(ownerWorkspace, () => proxyToProvider(request, resolvedModel, preparedProviderRequest, protocol, caller, undefined, retry, attempt?.probeKey, status => intermediateFailures.push(status)))
      } else upstream = await proxyToProvider(request, resolvedModel, preparedProviderRequest, protocol, caller, undefined, retry, attempt?.probeKey, status => intermediateFailures.push(status))
      await recordIntermediateFailures()
      if (attempt) attempt.probe = upstream.probe
      response = upstream.response
      upstreamUsage = upstream.usage
      streamUsage = upstream.streamUsage
    } catch {
      await recordIntermediateFailures()
      await releaseBudgetReservationWithLog(reservation)
      if (!retry || retry.count !== dispatchedBefore) {
        const usageInput = { routing, apiKeyId: apiKey.id, model: estimate.model, providerModelId: resolvedModel.providerModelId, protocol, upstreamProtocol: resolvedModel.upstreamProtocol, startedAt, status: 502, response: undefined, budgetState, shared: resolvedModel.shared, ...requestMetadata, ...attemptMetadata(attempt), requestFinal: true }
        if (attempt && retry) attempt.pending = usageInput
        else await recordGatewayUsageWithRetry(usageInput).catch(() => undefined)
      }
      if (request.signal.aborted) throw request.signal.reason
      recordLog("gateway.upstream.request.failed", { providerId: resolvedModel.providerId, model: resolvedModel.pricingGatewayModelId, status: 502 }, { level: "error" })
      return new Response(JSON.stringify({ error: { message: "Upstream request failed." } }), { status: 502, headers: { "content-type": "application/json", "x-rawroute-combo-terminal": "1" } })
    }
    if (response.ok && response.body && response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
      const trackedResponse = new Response(response.body, { status: response.status, statusText: response.statusText, headers: responseHeaders(response.headers) })
      deferredRelease = true
      void trackBackgroundTask((async () => {
        try {
          const collected = streamUsage ? await streamUsage : { usage: undefined, completedNormally: false, terminalEventSeen: false, firstByteAt: undefined }
          const streamStatus = collected.completedNormally ? response.status : 502
          await recordGatewayUsageWithRetry({ routing, apiKeyId: apiKey.id, model: estimate.model, providerModelId: resolvedModel.providerModelId, protocol, upstreamProtocol: resolvedModel.upstreamProtocol, startedAt, status: streamStatus, response: collected.usage, budgetState, shared: resolvedModel.shared, ...requestMetadata, ...attemptMetadata(attempt, response) })
            .catch((recordingError) => recordLog("gateway.unable.to.persist.usage.event", { error: recordingError instanceof Error ? recordingError.message : "Unknown error" }, { level: "warn" }))
          const details = { status: streamStatus, terminalEvent: collected.terminalEventSeen, usageKnown: collected.usage !== undefined }
          recordLog(streamStatus < 400 ? "gateway.request.completed" : "gateway.request.failed", {
            ...details, ...completionDetails(Date.now() - startedAtMs, collected.firstByteAt === undefined ? undefined : collected.firstByteAt - startedAtMs, collected.usage), streaming: true,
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
    if (retry && retry.count === dispatchedBefore) {
      await releaseBudgetReservationWithLog(reservation)
      return new Response(responseBody, { status: response.status, statusText: response.statusText, headers: responseHeaders(response.headers) })
    }
    const usage = upstreamUsage || actualResponseUsage(responseBody, response.headers.get("content-type"), tierProfile)
    const usageInput = { routing, apiKeyId: apiKey.id, model: estimate.model, providerModelId: resolvedModel.providerModelId, protocol, upstreamProtocol: resolvedModel.upstreamProtocol, startedAt, completedAt: new Date().toISOString(), status: response.status, response: usage, budgetState, shared: resolvedModel.shared, ...requestMetadata, ...attemptMetadata(attempt, response) }
    if (attempt && retry) attempt.pending = usageInput
    else await recordGatewayUsageWithRetry(usageInput).catch(() => recordLog("gateway.unable.to.persist.usage.event", {}, { level: "warn" }))
    if (response.ok) recordLog("gateway.request.completed", { status: response.status, ...completionDetails(Date.now() - startedAtMs, undefined, usage), streaming: false })
    else {
      const failure = await upstreamFailure(new Response(responseBody, { status: response.status, statusText: response.statusText, headers: responseHeaders(response.headers) }))
      if (!response.headers.has("retry-after") && failure.retrySeconds) response.headers.set("retry-after", String(failure.retrySeconds))
      recordLog("gateway.request.failed", { status: response.status, durationMs: Date.now() - startedAtMs, providerId: resolvedModel.providerId, model: resolvedModel.pricingGatewayModelId, source: "provider", errorCode: failure.errorCode || "unknown", retryAfter: failure.retrySeconds }, { level: "warn" })
    }
    await releaseBudgetReservationWithLog(reservation)
    if (attempt?.probe?.isAdmissible && !attempt.probe.isAdmissible()) {
      attempt.probe = undefined
      attempt.resumeMember = true
    }
    return new Response(responseBody, { status: response.status, statusText: response.statusText, headers: responseHeaders(response.headers) })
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
  providerModelId?: string
  protocol: Protocol
  upstreamProtocol: Protocol
  startedAt: string
  completedAt?: string
  status: number
  response: ReturnType<typeof extractUsageMetrics> | undefined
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
    pricingGroupId: undefined,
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
