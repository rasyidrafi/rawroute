// Each hostname includes its subdomains. Keep provider identity independent of
// the user-editable provider name and of individual endpoint URLs.
const knownProviders = [
  { id: "kenari", name: "Kenari", hostnames: ["kenari.id"] },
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

export function supportsProviderAccount(provider: { authType: string; baseUrl: string; prefix: string }): boolean {
  return provider.authType === "bearer" && detectKnownProvider(provider.baseUrl)?.id === "kenari" && isVerifiedKenariOrigin(provider.baseUrl) && provider.prefix !== "codex"
}
