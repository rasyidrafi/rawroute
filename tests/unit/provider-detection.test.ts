import { expect, test } from "bun:test"
import { detectKnownProvider } from "../../packages/gateway-ai/src/contracts/provider-detection"

test("detects a known provider by hostname, not URL text", () => {
  for (const url of ["https://kenari.id/v1", "https://API.KENARI.ID:443/v1"]) {
    expect(detectKnownProvider(url)?.id).toBe("kenari")
  }
  for (const url of ["", "not a url", "https://kenari.id.example.com", "https://example.com/kenari.id", "https://kenari.id@example.com"]) {
    expect(detectKnownProvider(url)).toBeUndefined()
  }
})
