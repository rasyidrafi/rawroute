import { expect, test } from "bun:test"
import { detectKnownProvider as detect, accountMatch } from "../../packages/gateway-ai/src/contracts/provider-detection"

const adapters = [
  { id: "kenari", name: "Kenari", hostname: "kenari.id", credential: "inference" as const, rules: [{ path: "/v1", protocols: ["openai-chat"], auth: ["bearer"] }] },
  { id: "tokenharbor", name: "Token Harbor", hostname: "tokenharbor.ai", credential: "inference" as const, rules: [
    { path: "/v1", protocols: ["openai-chat"], auth: ["bearer"] },
    { path: "/", protocols: ["anthropic-messages"], auth: ["bearer", "x-api-key"] },
  ] },
]

const detectKnownProvider = (url: string) => detect(url, adapters)
const supportsProviderAccount = (provider: Parameters<typeof accountMatch>[0]) => !!accountMatch(provider, adapters)
const isVerifiedKenariOrigin = (baseUrl: string) => supportsProviderAccount({ baseUrl, prefix: "test", protocol: "openai-chat", authType: "bearer" })

test("catalog matches require confirmation on custom URLs and no adapters means no detection", () => {
  const provider = { baseUrl: "https://proxy.test/v1", prefix: "proxy", protocol: "openai-chat", authType: "bearer",
    catalogLink: { providerId: "kenari", autoEnable: false, lastSyncedAt: "" } } as const
  expect(accountMatch(provider, adapters)?.confirmation).toBe(true)
  expect(accountMatch(provider, [])).toBeUndefined()
  expect(detect("https://kenari.id/v1", [])).toBeUndefined()
  expect(accountMatch({ ...provider, baseUrl: "https://tokenharbor.ai/v1" }, adapters)?.adapter.id).toBe("tokenharbor")
})

test("detects a known provider by hostname, not URL text", () => {
  for (const url of ["https://kenari.id/v1", "https://API.KENARI.ID:443/v1"]) {
    expect(detectKnownProvider(url)?.id).toBe("kenari")
  }
  for (const url of ["", "not a url", "https://kenari.id.example.com", "https://example.com/kenari.id", "https://kenari.id@example.com"]) {
    expect(detectKnownProvider(url)).toBeUndefined()
  }
})

test("verifies the exact canonical Kenari origin before account reads", () => {
  expect(isVerifiedKenariOrigin("https://kenari.id/v1")).toBe(true)
  for (const url of [
    "http://kenari.id/v1",
    "https://api.kenari.id/v1",
    "https://kenari.id:8443/v1",
    "https://user@kenari.id/v1",
    "https://kenari.id/v1/",
    "https://kenari.id/v2",
    "https://kenari.id/v1?redirect=evil",
    "https://kenari.id/v1#fragment",
  ]) {
    expect(isVerifiedKenariOrigin(url)).toBe(false)
  }
})

test("Token Harbor detection is broad but account eligibility follows saved configurations", async () => {
  const { normalizeProviderBaseUrl } = await import("../../packages/gateway-ai/src/contracts/provider-capabilities")
  expect(detectKnownProvider("https://api.tokenharbor.ai/v1")?.id).toBe("tokenharbor")
  const provider = { prefix: "harbor", authType: "bearer", protocol: "openai-chat", baseUrl: "https://tokenharbor.ai/v1" } as const
  expect(supportsProviderAccount(provider)).toBe(true)
  for (const authType of ["bearer", "x-api-key"] as const) {
    for (const input of ["https://tokenharbor.ai", "https://tokenharbor.ai/v1"]) {
      expect(supportsProviderAccount({ ...provider, protocol: "anthropic-messages", authType, baseUrl: normalizeProviderBaseUrl("anthropic-messages", input) })).toBe(true)
    }
  }
  for (const baseUrl of ["http://tokenharbor.ai/v1", "https://api.tokenharbor.ai/v1", "https://tokenharbor.ai:8443/v1", "https://user@tokenharbor.ai/v1", "https://tokenharbor.ai/v1?x=1", "https://tokenharbor.ai/v2"]) {
    expect(supportsProviderAccount({ ...provider, baseUrl })).toBe(false)
  }
  expect(supportsProviderAccount({ ...provider, authType: "x-api-key" })).toBe(false)
  expect(supportsProviderAccount({ ...provider, prefix: "codex" })).toBe(false)
})

test("session and snapshot bindings apply only to their selected target", () => {
  const target = { providerId: "p", apiKeyId: "k" }
  const provider = { baseUrl: "https://proxy.test/v1", prefix: "proxy", protocol: "openai-chat", authType: "bearer",
    catalogLink: { providerId: "meta", autoEnable: false, lastSyncedAt: "" } } as const
  const bound = { ...adapters[0], id: "muse-code", catalogId: "meta", hostname: "api.meta.ai", credential: "bridge" as const, targets: [target] }
  const key = { ...adapters[0], id: "meta", hostname: "api.meta.ai" }
  const snapshot = { ...bound, id: "antigravity", hostname: "", rules: [], catalogId: undefined }
  expect(accountMatch(provider, [bound, key], target)).toEqual({ adapter: bound, confirmation: false })
  expect(accountMatch(provider, [bound, key], { ...target, apiKeyId: "another" })).toEqual({ adapter: key, confirmation: true })
  expect(accountMatch(provider, [snapshot], target)?.adapter.id).toBe("antigravity")
  expect(accountMatch(provider, [snapshot], { ...target, apiKeyId: "another" })).toBeUndefined()
})
