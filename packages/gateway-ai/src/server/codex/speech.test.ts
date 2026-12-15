import { describe, expect, test } from "bun:test"
import type { ProviderApiKey } from "../../contracts/domain"
import { createSpeaker } from "./speech"

const account = { id: "credential", providerId: "codex", accountId: "account" } as ProviderApiKey
function request(fields: Record<string, unknown> = {}) {
  return new Request("https://gateway.test/v1/audio/speech", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "codex-speech", input: "Hello", language: "en-US", ...fields }) })
}

describe("Codex speech", () => {
  test("sends supported options to the fixed OAuth endpoint and returns MP3 bytes", async () => {
    const speak = createSpeaker(async (selected, url, init, _version, _before, expected) => {
      expect(selected).toBe(account)
      expect(url).toBe("https://chatgpt.com/backend-api/pronunciation/synthesize?format=mp3")
      expect(expected).toBe("account")
      expect(init?.redirect).toBe("error")
      expect(JSON.parse(init?.body as string)).toEqual({ text: "Hello", pronunciation_language: "en-US", speed: 1.5 })
      return Response.json({ base64: "SUQz", contentType: "audio/mpeg" })
    })
    const response = await speak(request({ model: "codex/codex-speech", voice: "default", language: " en-US ", speed: 1.5, response_format: "mp3" }), account)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("audio/mpeg")
    expect(await response.text()).toBe("ID3")
  })

  test("rejects unsupported or invalid options before dispatch", async () => {
    const speak = createSpeaker(async () => { throw new Error("unexpected dispatch") })
    for (const fields of [{ model: "tts-1" }, { voice: "alloy" }, { language: "" }, { language: null }, { input: " " }, { speed: 0 }, { response_format: "wav" }, { instructions: "quiet" }]) {
      expect((await speak(request(fields), account)).status).toBe(400)
    }
  })

  test("bounds data and sanitizes upstream failures and malformed audio", async () => {
    const oversized = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(32769)); controller.close() } })
    const speak = createSpeaker(async () => Response.json({ base64: "a!!!", contentType: "audio/mpeg" }))
    expect((await speak(new Request("https://gateway.test", { method: "POST", headers: { "content-type": "application/json" }, body: oversized }), account)).status).toBe(413)
    expect((await speak(request(), account)).status).toBe(502)
    const upstream = createSpeaker(async () => new Response("secret", { status: 429 }))
    const response = await upstream(request(), account)
    expect(response.status).toBe(429)
    expect(await response.text()).not.toContain("secret")
    const tooLarge = createSpeaker(async () => new Response("x".repeat(16 * 1024 * 1024 + 1)))
    expect((await tooLarge(request(), account)).status).toBe(502)
  })
})
