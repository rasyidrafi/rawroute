import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { assertUnmeteredGatewayRequestAllowed, BudgetModelExcludedError, BudgetPricingUnavailableError } from "../analytics"
import { CODEX_IMAGE_TIMEOUT_MS, generateCodexImages } from "../codex/upstream"
import { boundedBody } from "../realtime-body"
import type { Model, Provider, ProviderApiKey } from "../../contracts/domain"
import { listModels, listProviderApiKeys, listProviders } from "../store"
import { admitGatewayExecution, gatewayDrainSignal } from "./admission"
import { retryAfterMs } from "./retry-failure"
import { retryClock, retryTraffic, type RetryTarget } from "./retry-traffic"

const imageModels = ["gpt-image-2", "gpt-image-1.5"] as const
const inputLimit = 256 * 1024
const outputLimit = 64 * 1024 * 1024
const options = new Set(["prompt", "model", "n", "size", "quality", "background", "output_format", "output_compression", "moderation", "user", "response_format", "stream", "partial_images"])

function imageError(message: string, status: number, type: string, extra: { code?: string; param?: string } = {}, headers?: HeadersInit) {
  return Response.json({ error: { message, type, ...extra } }, { status, headers })
}

function invalid(message: string, param?: string, status = 400) {
  return imageError(message, status, "invalid_request_error", param ? { param } : {})
}

function eligibleAccount(account: ProviderApiKey) {
  return account.enabled && account.credentialKind === "codex-oauth" && Boolean(account.accountId)
}

function configuredModel(provider: Provider, models: Model[], model: string) {
  return models.find(row => row.providerId === provider.id && (row.gatewayModelId || row.id) === `codex/${model}`)
}

export function imageCatalog(providers: Provider[], models: Model[], accounts: ProviderApiKey[]) {
  const provider = providers.find(row => row.enabled && row.prefix === "codex")
  if (!provider || !accounts.some(eligibleAccount)) return []
  return imageModels.filter(model => configuredModel(provider, models, model)?.enabled !== false)
    .map(model => ({ id: `codex/${model}`, object: "model" as const, created: Math.floor(Date.parse(provider.createdAt) / 1000), owned_by: "codex", protocol: "openai-images" }))
}

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

async function imagePayload(request: Request, signal: AbortSignal) {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") || "")) return invalid("Expected application/json.", undefined, 415)
  if (!request.body) return invalid("A JSON body is required.")
  let body: unknown
  try {
    const bytes = await boundedBody(request, inputLimit, signal)
    if (!bytes) return invalid("Image generation request is too large.", undefined, 413)
    body = JSON.parse(bytes.toString())
  } catch {
    signal.throwIfAborted()
    return invalid("Invalid JSON body.")
  }
  if (!object(body)) return invalid("Expected a JSON object.")
  for (const key of Object.keys(body)) if (!options.has(key)) return invalid("Unknown image generation option.", key)
  if (typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 32_000) return invalid("Prompt must be a non-empty string of at most 32000 characters.", "prompt")
  const requestedModel = body.model === undefined ? imageModels[0] : body.model
  const model = typeof requestedModel === "string" ? imageModels.find(id => requestedModel === id || requestedModel === `codex/${id}`) : undefined
  if (!model) return imageError("Image generation model not found.", 404, "invalid_request_error", { code: "model_not_found", param: "model" })
  if (body.stream !== undefined && typeof body.stream !== "boolean") return invalid("Stream must be a boolean.", "stream")
  if (body.response_format !== undefined && body.response_format !== "b64_json") return invalid("GPT Image models return b64_json, not URLs.", "response_format")
  delete body.response_format
  const payload: Record<string, unknown> = { ...body, model }
  return { payload, model }
}

function upstreamError(upstream: Response, target: RetryTarget, dispatchedAt: number) {
  const { status } = upstream
  if (status === 429) {
    const now = retryClock()
    const delay = retryAfterMs(upstream.headers, now)
    const headers = new Headers({ "x-should-retry": "false" })
    if (delay !== undefined) {
      const until = retryTraffic.defer(target, "rate-limit", status, now + delay, now, dispatchedAt)
      headers.set("retry-after", String(Math.ceil((until - now) / 1_000)))
    }
    return imageError("The connected Codex account is rate limited.", 429, "rate_limit_error", { code: "rate_limit_exceeded" }, headers)
  }
  if (status === 400 || status === 422) return invalid("The connected Codex account rejected the image generation parameters.", undefined, status)
  if (status === 403 || status === 404) return imageError("The connected Codex account does not have access to this image model.", status, "invalid_request_error", { code: "model_not_available" })
  return imageError("The Codex image service failed.", 502, "server_error")
}

function streamImages(body: ReadableStream<Uint8Array>, signal: AbortSignal, release: () => void) {
  const reader = body.getReader()
  let total = 0
  const finish = () => {
    signal.removeEventListener("abort", abort)
    release()
  }
  let abort: () => void
  return new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        controller.error(signal.reason)
        finish()
        void reader.cancel(signal.reason).catch(() => undefined)
      }
      if (signal.aborted) abort()
      else signal.addEventListener("abort", abort, { once: true })
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (signal.aborted) return
        if (done) {
          finish()
          controller.close()
        } else {
          total += value.byteLength
          if (total > outputLimit) throw new Error("Image generation stream exceeded its size limit.")
          controller.enqueue(value)
        }
      } catch (error) {
        finish()
        controller.error(error)
        void reader.cancel(error).catch(() => undefined)
      }
    },
    async cancel(reason) {
      finish()
      await reader.cancel(reason).catch(() => undefined)
    },
  })
}

async function imageResult(response: Response, signal: AbortSignal) {
  const bytes = await boundedBody(response, outputLimit, signal)
  const value: unknown = bytes && JSON.parse(bytes.toString())
  if (!object(value) || typeof value.created !== "number" || !Array.isArray(value.data) || !value.data.length ||
    !value.data.every(row => object(row) && typeof row.b64_json === "string" && row.b64_json.length > 0)) throw new Error("Invalid image response.")
  return new Response(bytes, { headers: { "content-type": "application/json", "cache-control": "no-store" } })
}

export async function imagesRequest(request: Request, apiKeyId: string) {
  if (request.method !== "POST") return imageError("Method not allowed.", 405, "invalid_request_error", {}, { allow: "POST" })
  let release: () => void
  try { release = admitGatewayExecution() }
  catch { return imageError("Gateway is draining requests for maintenance.", 503, "server_error") }
  const drain = gatewayDrainSignal()
  const timeout = AbortSignal.timeout(CODEX_IMAGE_TIMEOUT_MS)
  const signal = AbortSignal.any([request.signal, drain, timeout])
  let streaming = false
  try {
    const parsed = await imagePayload(request, signal)
    if (parsed instanceof Response) return parsed
    const { payload, model } = parsed
    const [providers, models] = await Promise.all([listProviders(), listModels()])
    const provider = providers.find(row => row.enabled && row.prefix === "codex")
    const configured = provider && configuredModel(provider, models, model)
    if (!provider || configured?.enabled === false) return imageError("Codex image model is unavailable.", 503, "server_error")
    await assertUnmeteredGatewayRequestAllowed(apiKeyId, [model, `codex/${model}`, configured?.id])
    const account = (await listProviderApiKeys(provider.id)).find(eligibleAccount)
    if (!account) return imageError("Connect and enable a Codex account to use image generation.", 503, "server_error")

    // Image generation is single-shot. Only its client hint uses the shared policy.
    const target = { owner: currentWorkspaceId(), provider: provider.id, model, credential: account.id, accountId: account.accountId }
    const dispatchedAt = retryClock()
    const upstream = await generateCodexImages(account, payload, signal)
    if (!upstream.ok) {
      void upstream.body?.cancel().catch(() => undefined)
      return upstreamError(upstream, target, dispatchedAt)
    }
    retryTraffic.succeeded(target, dispatchedAt)
    const contentType = upstream.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()
    if (payload.stream === true && contentType === "text/event-stream" && upstream.body) {
      const response = new Response(streamImages(upstream.body, signal, release), { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } })
      streaming = true
      return response
    }
    if (payload.stream !== true && contentType === "application/json") return await imageResult(upstream, signal)
    void upstream.body?.cancel().catch(() => undefined)
    return imageError("Unexpected response from the Codex image service.", 502, "server_error")
  } catch (error) {
    if (error instanceof BudgetModelExcludedError) return imageError(error.message, error.status, "invalid_request_error", { code: error.code })
    if (error instanceof BudgetPricingUnavailableError) return imageError(error.message, error.status, "server_error")
    if (drain.aborted) return imageError("Gateway is draining requests for maintenance.", 503, "server_error")
    if (timeout.aborted) return imageError("Image generation timed out.", 504, "server_error")
    return imageError("The Codex image service failed.", 502, "server_error")
  } finally { if (!streaming) release() }
}
