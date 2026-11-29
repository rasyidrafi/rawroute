// Each hostname includes its subdomains. Keep provider identity independent of
// the user-editable provider name and of individual endpoint URLs.
const knownProviders = [
  { id: "kenari", name: "Kenari", hostnames: ["kenari.id"] },
  { id: "tokenharbor", name: "Token Harbor", hostnames: ["tokenharbor.ai"] },
] as const

export type KnownProvider = (typeof knownProviders)[number]

export function detectKnownProvider(baseUrl: string): KnownProvider | undefined {
  try {
    const hostname = new URL(baseUrl).hostname
    return knownProviders.find((provider) => provider.hostnames.some(
      (domain: string) => hostname === domain || hostname.endsWith(`.${domain}`),
    ))
  } catch {
    return undefined
  }
}

/**
 * Kenari account reads require the exact canonical origin. Hostname-based
 * detection alone would let userinfo, path, and non-https bases reach
 * the adapter, so it additionally demands canonical https scheme and
 * no credentials, port, trailing slash, or extra path.
 */
export function isVerifiedKenariOrigin(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl)
    return url.protocol === "https:" && url.hostname === "kenari.id" && !url.username && !url.password && !url.port && url.pathname === "/v1" && !url.search && !url.hash
  } catch {
    return false
  }
}

export function isVerifiedTokenHarborOrigin(provider: { authType: string; baseUrl: string; protocol: string }): boolean {
  try {
    const url = new URL(provider.baseUrl)
    if (url.protocol !== "https:" || url.hostname !== "tokenharbor.ai" || url.username || url.password || url.port || url.search || url.hash) return false
    if (provider.protocol === "anthropic-messages") return url.pathname === "/" && (provider.authType === "bearer" || provider.authType === "x-api-key")
    return (provider.protocol === "openai-chat" || provider.protocol === "openai-responses") && url.pathname === "/v1" && provider.authType === "bearer"
  } catch {
    return false
  }
}

export function supportsProviderAccount(provider: { authType: string; baseUrl: string; prefix: string; protocol: string }): boolean {
  if (provider.prefix === "codex") return false
  return (provider.authType === "bearer" && isVerifiedKenariOrigin(provider.baseUrl)) || isVerifiedTokenHarborOrigin(provider)
}
