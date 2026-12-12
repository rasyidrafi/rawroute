import type { Provider } from "./domain"

export interface AccountAdapter {
  id: string
  catalogId?: string
  name: string
  hostname: string
  credential: "inference" | "bridge"
  targets?: { providerId: string; apiKeyId: string }[]
  rules: { path: string; protocols: string[]; auth: string[] }[]
}

export function detectKnownProvider(baseUrl: string, adapters: AccountAdapter[], catalogId?: string) {
  try {
    const { hostname } = new URL(baseUrl)
    return adapters.find(a => a.hostname && (hostname === a.hostname || hostname.endsWith(`.${a.hostname}`)))
      ?? adapters.find(a => (a.catalogId ?? a.id) === catalogId)
  } catch {
    return undefined
  }
}

export function accountMatch(provider: Pick<Provider, "baseUrl" | "prefix" | "authType" | "protocol" | "catalogLink">, adapters: AccountAdapter[], target?: { providerId: string; apiKeyId: string }) {
  if (provider.prefix === "codex" || provider.authType === "none") return
  const eligible = adapters.filter(a => a.credential === "inference" || a.targets?.some(t =>
    t.providerId === target?.providerId && t.apiKeyId === target?.apiKeyId))
  const explicit = eligible.find(a => a.credential === "bridge" && !a.hostname && !a.rules.length)
  if (explicit) return { adapter: explicit, confirmation: false }
  const adapter = detectKnownProvider(provider.baseUrl, eligible, provider.catalogLink?.providerId)
  if (!adapter) return
  const url = new URL(provider.baseUrl)
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return
  const rules = adapter.rules.filter(rule => rule.protocols.includes(provider.protocol) && rule.auth.includes(provider.authType))
  if (!rules.length) return
  if (url.hostname === adapter.hostname && !url.port && rules.some(rule => rule.path === url.pathname)) {
    return { adapter, confirmation: false }
  }
  if ((adapter.catalogId ?? adapter.id) === provider.catalogLink?.providerId) return { adapter, confirmation: adapter.credential === "inference" }
}
