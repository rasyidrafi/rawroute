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
