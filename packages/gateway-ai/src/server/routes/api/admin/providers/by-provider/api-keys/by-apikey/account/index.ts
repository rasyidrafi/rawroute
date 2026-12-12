import { createHmac, randomBytes } from "node:crypto"
import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { accountMatch } from "../../../../../../../../../contracts/provider-detection"
import { jsonError } from "@rawroute/observability/contracts/http"

import { accountAdapters, readAccount, unavailable } from "../../../../../../../../provider-account"
import { recordLog } from "../../../../../../../../logging"
import { withProviderCredentialRoutingSnapshot } from "../../../../../../../../store"

/**
 * Account overview for one provider API key. Eligibility is checked and the
 * upstream requests are initiated inside the synchronous provider/credential
 * snapshot callback; the resulting promises are awaited after the callback
 * returns, outside the database queue. Config edits after dispatch do not alter
 * the outbound request, and the key value is never returned to the browser.
 */
export function GET(_request: Request, params: Params) {
  return overview(params)
}

// Confirmation is valid only for the same committed destination and key.
// A restart invalidates outstanding approvals without storing any key hashes.
const confirmationKey = randomBytes(32)
type Params = { providerId: string; apiKeyId: string }

export async function POST(request: Request, params: Params) {
  const confirmation = await request.json().catch(() => null)
  if (!confirmation?.id || !confirmation.hostname || !confirmation.revision) return jsonError("Confirm the account provider.", 400)
  return overview(params, confirmation)
}

async function overview(params: Params, confirmed?: { id: string; hostname: string; revision: string }) {
  const { providerId, apiKeyId } = params
  try {
    const adapters = await accountAdapters()
    const dispatched = await withProviderCredentialRoutingSnapshot(providerId, (snapshot) => {
      const provider = snapshot.provider
      const apiKey = snapshot.apiKeys.find((entry) => entry.id === apiKeyId)
      const secret = apiKey?.key
      const match = provider && accountMatch(provider, adapters, params)
      const confirmation = match?.confirmation && provider && secret ? {
        id: match.adapter.id, hostname: match.adapter.hostname,
        revision: createHmac("sha256", confirmationKey).update(JSON.stringify([
          currentWorkspaceId(), providerId, apiKeyId, provider.baseUrl, provider.protocol, provider.authType,
          match.adapter.id, match.adapter.hostname, secret,
        ])).digest("hex"),
      } : undefined
      const approved = confirmed
        ? !!confirmation && confirmed.id === confirmation.id && confirmed.hostname === confirmation.hostname && confirmed.revision === confirmation.revision
        : !confirmation
      const pending = match && approved && secret && secret !== "__unchanged__"
        ? readAccount(match.adapter, secret, params) : undefined
      return { provider, apiKey, secret, pending, confirmation }
    })
    if (!dispatched.provider) return jsonError("Provider not found.", 404)
    if (dispatched.provider.prefix === "codex") return jsonError("Codex accounts do not have API key account overviews.", 400)
    const apiKey = dispatched.apiKey
    if (!apiKey) return jsonError("API key not found.", 404)
    const secret = dispatched.secret
    if (!secret || secret === "__unchanged__") return jsonError("API key value is unavailable.", 400)
    const { provider, pending, confirmation } = dispatched
    const result = pending ? await pending : {
      ...unavailable("unsupported", "This provider does not offer an account overview."), confirmation,
    }
    const detail = {
      provider: { id: provider.id, name: provider.name, prefix: provider.prefix },
      apiKey: { id: apiKey.id, name: apiKey.name, enabled: apiKey.enabled, createdAt: apiKey.createdAt },
      sharedAccountNote: "Other keys from the same account can show the same figures.",
      fetchedAt: new Date().toISOString(),
      ...result,
    }
    recordLog("admin.provider.api.key.account.read", { providerId, apiKeyId, status: detail.status }, { level: "info" })
    return Response.json(detail, { headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    recordLog("admin.provider.api.key.account.read.failed", { providerId, apiKeyId, error: error instanceof Error ? error.message : "Unknown error" }, { level: "error" })
    return jsonError("Unable to read account data.", 500)
  }
}
