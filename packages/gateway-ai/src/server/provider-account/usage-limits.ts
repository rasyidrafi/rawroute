import { accountMatch } from "../../contracts/provider-detection"
import type { ProviderAccountDetail } from "../../contracts/provider-account"
import { listProviders, withProviderCredentialRoutingSnapshot } from "../store"
import { accountAdapters, readAccount, unavailable } from "./index"

export async function usageLimits() {
  const adapters = await accountAdapters()
  const headers = { "Cache-Control": "no-store" }
  if (!adapters.length) return Response.json({ available: false }, { headers })
  const pending: Promise<ProviderAccountDetail>[] = []
  const providers = await listProviders()
  await Promise.all(providers.map(({ id }) =>
    withProviderCredentialRoutingSnapshot(id, ({ provider, apiKeys }) => {
      if (!provider || provider.prefix === "codex") return
      for (const { id: apiKeyId, name, enabled, createdAt, key } of apiKeys) {
        const target = { providerId: id, apiKeyId }
        const match = accountMatch(provider, adapters, target)
        // Only the individual account page can approve a custom destination.
        const result = match && !match.confirmation && key && key !== "__unchanged__"
          ? readAccount(match.adapter, key, target)
          : Promise.resolve(unavailable("unsupported", match?.confirmation ? "Confirm the provider on the key page." : ""))
        pending.push(result.then(data => ({
          ...data,
          provider: { id, name: provider.name, prefix: provider.prefix },
          apiKey: { id: apiKeyId, name, enabled, createdAt },
          sharedAccountNote: "Other keys from the same account can show the same figures.",
          fetchedAt: new Date().toISOString(),
        })))
      }
    })
  ))
  return Response.json({ available: true, details: await Promise.all(pending) }, { headers })
}
