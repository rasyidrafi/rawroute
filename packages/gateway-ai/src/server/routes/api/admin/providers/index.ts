import { usageLimits } from "../../../../provider-account/usage-limits"
import { accountAdapters } from "../../../../provider-account"
import { normalizeProviderBaseUrl } from "../../../../../contracts/provider-capabilities"
import { jsonError } from "@rawroute/observability/contracts/http"
import { cleanId } from "../../../../model-identifiers"
import { recordLog } from "../../../../logging"
import { validateProviderHeaders } from "../../../../provider-headers"
import { listProviders, upsertProvider } from "../../../../store"
import type { Protocol, Provider } from "../../../../../contracts/domain"

export async function GET(request?: Request) {
  if (request && new URL(request.url).searchParams.has("accountAdapters")) return Response.json(await accountAdapters(), { headers: { "Cache-Control": "no-store" } })
  if (request && new URL(request.url).searchParams.has("usageLimits")) return usageLimits()
  const providers = await listProviders()
  return Response.json({ providers })
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null) as Record<string, unknown> | null
  if (!body) return jsonError("Invalid request.", 400)
  const input = body.provider as (Partial<Provider> & { originalId?: string; authType?: string }) | undefined
  if (!input) return jsonError("Provider payload is required.", 400)

  try {
    const prefix = cleanId(input.prefix || "")
    const name = typeof input.name === "string" ? input.name.trim() : ""
    const rawBaseUrl = typeof input.baseUrl === "string" ? input.baseUrl.trim().replace(/\/$/, "") : ""
    if (!prefix || !name || !rawBaseUrl || !input.protocol) throw new Error("Provider fields are incomplete.")
    if (prefix === "codex") throw new Error("This provider prefix is reserved by RawRoute.")
    if (!["openai-chat", "openai-responses", "anthropic-messages"].includes(input.protocol)) throw new Error("Invalid provider protocol.")
    if (input.authType !== undefined && !["bearer", "x-api-key", "none"].includes(input.authType)) throw new Error("Invalid provider authentication type.")
    if (input.supportPromptCacheKey !== undefined && typeof input.supportPromptCacheKey !== "boolean") throw new Error("supportPromptCacheKey must be a boolean.")
    if (input.stripPromptCacheOptions !== undefined && typeof input.stripPromptCacheOptions !== "boolean") throw new Error("stripPromptCacheOptions must be a boolean.")
    if (input.reasoningSummaries !== undefined && typeof input.reasoningSummaries !== "boolean") throw new Error("reasoningSummaries must be a boolean.")
    new URL(rawBaseUrl)
    const baseUrl = normalizeProviderBaseUrl(input.protocol as Protocol, rawBaseUrl)
    const authType = (input.authType || "bearer") as Provider["authType"]
    const openAICompatible = input.protocol !== "anthropic-messages"
    const provider = await upsertProvider({
      originalId: input.originalId,
      name,
      prefix,
      baseUrl,
      protocol: input.protocol as Protocol,
      authType,
      headers: validateProviderHeaders(input.headers || {}),
      supportPromptCacheKey: openAICompatible ? input.supportPromptCacheKey : false,
      stripPromptCacheOptions: openAICompatible ? input.stripPromptCacheOptions : false,
      reasoningSummaries: input.protocol === "openai-responses" ? input.reasoningSummaries : false,
      enabled: input.enabled,
    })
    recordLog("admin.provider.saved", { providerId: provider.id }, { level: "info" })
    return Response.json({ ok: true, providerId: provider.id })
  } catch (error) {
    recordLog("admin.provider.save.failed", { error: error instanceof Error ? error.message : "Unknown error" }, { level: "error" })
    return jsonError(error instanceof Error ? error.message : "Unable to save provider.", 400)
  }
}
