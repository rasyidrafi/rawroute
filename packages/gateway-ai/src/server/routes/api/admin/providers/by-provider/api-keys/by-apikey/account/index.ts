import { jsonError } from "@rawroute/observability/contracts/http"

import { buildProviderAccountDetail, providerAccountAdapter } from "../../../../../../../../provider-account"
import { recordLog } from "../../../../../../../../logging"
import { withProviderCredentialRoutingSnapshot } from "../../../../../../../../store"

/**
 * Account overview for one provider API key. Eligibility is checked and the
 * upstream requests are initiated inside the synchronous provider/credential
 * snapshot callback; the resulting promises are awaited after the callback
 * returns, outside the database queue. Config edits after dispatch do not alter
 * the outbound request, and the key value is never returned to the browser.
 */
export async function GET(_request: Request, params: { providerId: string; apiKeyId: string }) {
  const { providerId, apiKeyId } = params
  try {
    const dispatched = await withProviderCredentialRoutingSnapshot(providerId, (snapshot) => {
      const provider = snapshot.provider
      const apiKey = snapshot.apiKeys.find((entry) => entry.id === apiKeyId)
      const secret = apiKey?.key
      const adapter = provider ? providerAccountAdapter(provider) : undefined
      const pending = provider && apiKey && secret && secret !== "__unchanged__" && adapter
        ? adapter(secret)
        : undefined
      return { provider, apiKey, secret, pending }
    })
    if (!dispatched.provider) return jsonError("Provider not found.", 404)
    if (dispatched.provider.prefix === "codex") return jsonError("Codex accounts do not have API key account overviews.", 400)
    const apiKey = dispatched.apiKey
    if (!apiKey) return jsonError("API key not found.", 404)
    const secret = dispatched.secret
    if (!secret || secret === "__unchanged__") return jsonError("API key value is unavailable.", 400)
    const detail = await buildProviderAccountDetail(dispatched.provider, {
      id: apiKey.id,
      name: apiKey.name,
      enabled: apiKey.enabled,
      createdAt: apiKey.createdAt,
    }, secret, dispatched.pending)
    recordLog("admin.provider.api.key.account.read", { providerId, apiKeyId, status: detail.status }, { level: "info" })
    return Response.json(detail)
  } catch (error) {
    recordLog("admin.provider.api.key.account.read.failed", { providerId, apiKeyId, error: error instanceof Error ? error.message : "Unknown error" }, { level: "error" })
    return jsonError("Unable to read account data.", 500)
  }
}
