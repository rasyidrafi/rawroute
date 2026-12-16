import { expect, test } from "bun:test"
import { realtimeRelay } from "./realtime-relay"
import { StandardRealtimeSidebandError } from "./codex/realtime"

test("Bun sideband authenticates before upgrade, relays both ways and ends on force stop", async () => {
  const upstream = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req, server) { if (!server.upgrade(req)) return new Response(null, { status: 400 }) },
    websocket: {
      open(ws) { ws.send("delegation.created") },
      message(ws, data) { ws.send("received:" + data) },
    },
  })
  const controller = new AbortController()
  const close = () => controller.abort()
  const relay = realtimeRelay(async request => {
    if (request.headers.get("authorization") !== "Bearer test") return new Response(null, { status: 401 })
    return { close, signal: controller.signal, connect: async () => {
      const socket = new WebSocket("ws://127.0.0.1:" + upstream.port)
      controller.signal.addEventListener("abort", () => socket.close())
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve()
        socket.onerror = reject
      })
      return socket
    } }
  })
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", websocket: relay.websocket,
    routes: { "/v1/*": () => new Response("wrong route"), "/v1/realtime": { GET: relay.upgrade } },
  })
  try {
    const url = "ws://127.0.0.1:" + server.port + "/v1/realtime?call_id=a"
    const denied = new WebSocket(url)
    await new Promise<void>((resolve, reject) => { denied.onerror = () => resolve(); denied.onopen = reject })
    const Client = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket
    const ws = new Client(url, { headers: { authorization: "Bearer test" } })
    const messages: string[] = []
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => ws.send("delegation.context.append")
      ws.onerror = reject
      ws.onmessage = event => {
        messages.push(event.data)
        if (messages.length === 2) close()
      }
      ws.onclose = () => resolve()
    })
    expect(messages).toEqual(["delegation.created", "received:delegation.context.append"])
  } finally {
    close()
    await Promise.all([server.stop(true), upstream.stop(true)])
  }
})

test("reports a failed standard sideband without exposing upstream details", async () => {
  const controller = new AbortController()
  const relay = realtimeRelay(async () => ({
    signal: controller.signal,
    close: () => controller.abort(),
    connect: async () => { throw new StandardRealtimeSidebandError() },
  }))
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", websocket: relay.websocket, routes: { "/v1/realtime": { GET: relay.upgrade } } })
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/realtime?call_id=test`, { headers: { upgrade: "websocket" } })
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: { type: "server_error", code: "realtime_sideband_unavailable", message: "Realtime sideband is unavailable. Use the WebRTC data channel or a direct WebSocket." } })
    expect(controller.signal.aborted).toBe(true)
  } finally { await server.stop(true) }
})
