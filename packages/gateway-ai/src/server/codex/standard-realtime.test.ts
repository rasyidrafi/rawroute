import { describe, expect, test } from "bun:test"
import type { ProviderApiKey } from "../../contracts/domain"
import { createStandardRealtimeAdapter } from "./standard-realtime"

const account = { accountId: "account" } as ProviderApiKey
const headers = async () => ({ authorization: "Bearer secret", "chatgpt-account-id": "account" })
class Socket extends EventTarget { closed = false; close() { this.closed = true } }

describe("standard realtime", () => {
  test("opens the fixed OAuth endpoint and closes on abort", async () => {
    const socket = new Socket()
    let url = ""
    let sent: Record<string, string> = {}
    const open = createStandardRealtimeAdapter({ headers, socket: (address, values) => { url = address; sent = values; return socket as unknown as WebSocket } })
    const controller = new AbortController()
    const result = open(account, "gpt-4o-realtime-preview", controller.signal)
    await Promise.resolve()
    socket.dispatchEvent(new Event("open"))
    expect(await result).toBe(socket as unknown as WebSocket)
    expect(url).toBe("wss://api.openai.com/v1/realtime?model=gpt-4o-realtime-preview")
    expect(sent).toEqual({ authorization: "Bearer secret", "chatgpt-account-id": "account", originator: "Codex Desktop" })
    controller.abort()
    expect(socket.closed).toBe(true)
  })
  test("rejects invalid model and abort during connection", async () => {
    const socket = new Socket()
    const open = createStandardRealtimeAdapter({ headers, socket: () => socket as unknown as WebSocket })
    await expect(open(account, "gpt-live-1.1-codex", new AbortController().signal)).rejects.toThrow("Invalid realtime model")
    const controller = new AbortController()
    const pending = open(account, "gpt-realtime", controller.signal)
    await Promise.resolve()
    controller.abort()
    await expect(pending).rejects.toThrow("cancelled")
    expect(socket.closed).toBe(true)
  })
})

test("opens a transcription-only socket with Codex OAuth", async () => {
  const socket = new Socket()
  const open = createStandardRealtimeAdapter({ headers, socket: (address, values) => {
    expect(address).toBe("wss://api.openai.com/v1/realtime?intent=transcription")
    expect(values.authorization).toBe("Bearer secret")
    return socket as unknown as WebSocket
  } })
  const controller = new AbortController()
  const connected = open(account, "gpt-live-transcribe", controller.signal)
  await Promise.resolve()
  socket.dispatchEvent(new Event("open"))
  await connected
  controller.abort()
  expect(socket.closed).toBe(true)
})
