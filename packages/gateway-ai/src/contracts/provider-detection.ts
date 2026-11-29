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
