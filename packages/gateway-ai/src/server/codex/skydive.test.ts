import { describe, expect, test } from "bun:test"
import type { ProviderApiKey } from "../../contracts/domain"
import { createSkydiveAdapter } from "./skydive"

const account = { accountId: "account" } as ProviderApiKey
const headers = async () => ({ authorization: "Bearer secret", "chatgpt-account-id": "account" })

describe("Skydive signaling", () => {
  test("maps the Freefall request and keeps credentials on the fixed destination", async () => {
    let url = ""
    let init: RequestInit | undefined
    const call = createSkydiveAdapter({ headers, fetch: (async (input: string | URL | Request, options?: RequestInit) => { url = String(input); init = options; return Response.json({ transport: { sdp: "answer" } }) }) as unknown as typeof fetch })
    expect(await call(account, "offer", { instructions: "context", prompt: "hello", reasoning_effort: "high", platform: "macos", drawing: true }, new AbortController().signal)).toEqual({ sdp: "answer" })
    expect(url).toBe("https://chatgpt.com/realtime/sd")
    expect(init?.redirect).toBe("error")
    expect(JSON.parse(String(init?.body))).toEqual({ session: { type: "skydive", context: "context", computer: { platform: "macos", command_extensions: ["hangup"], reasoning_effort: "high", timing: { sleep_mode: "relative", client_monotonic: true, client_action_freshness: true }, drawing: { supported: ["ink", "annotations.clear"] } }, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }] }, transport: { type: "webrtc", dcid: 0, sdp: "offer" } })
  })
  test("rejects invalid fields, account changes and malformed answers without leaking upstream bodies", async () => {
    let calls = 0
    const call = createSkydiveAdapter({ headers, fetch: (async () => { calls++; return new Response('{"secret":"private"}') }) as unknown as typeof fetch })
    await expect(call(account, "offer", { instructions: "x", platform: "linux" }, new AbortController().signal)).rejects.toThrow("Invalid Skydive session")
    await expect(call(account, "offer", { instructions: "x", extra: true }, new AbortController().signal)).rejects.toThrow("Invalid Skydive session")
    expect(calls).toBe(0)
    await expect(call(account, "offer", { instructions: "x" }, new AbortController().signal)).rejects.toThrow("Invalid Skydive answer")
    const bad = createSkydiveAdapter({ headers: async () => ({ authorization: "Bearer secret", "chatgpt-account-id": "other" }), fetch: (async () => { throw new Error("unexpected") }) as unknown as typeof fetch })
    await expect(bad(account, "offer", { instructions: "x" }, new AbortController().signal)).rejects.toThrow("unavailable")
  })
})
