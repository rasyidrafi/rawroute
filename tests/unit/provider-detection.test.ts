import { expect, test } from "bun:test"
import { detectKnownProvider, isVerifiedKenariOrigin } from "../../packages/gateway-ai/src/contracts/provider-detection"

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
  const { supportsProviderAccount } = await import("../../packages/gateway-ai/src/contracts/provider-detection")
  const { normalizeProviderBaseUrl } = await import("../../packages/gateway-ai/src/contracts/provider-capabilities")
  expect(detectKnownProvider("https://api.tokenharbor.ai/v1")?.id).toBe("tokenharbor")
  const provider = { prefix: "harbor", authType: "bearer", protocol: "openai-chat", baseUrl: "https://tokenharbor.ai/v1" }
  expect(supportsProviderAccount(provider)).toBe(true)
  for (const authType of ["bearer", "x-api-key"]) {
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
