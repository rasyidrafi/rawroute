import type { Server, ServerWebSocket, WebSocketHandler } from "bun"
import { claimRealtimeCall } from "./gateway/realtime"

type Claim = Exclude<Awaited<ReturnType<typeof claimRealtimeCall>>, Response>
type Relay = { upstream: WebSocket; close: () => void; pending: string[]; peer?: ServerWebSocket<Relay> }
const maxBytes = 1024 * 1024

// Bun upgrades cannot return a Response through the normal HTTP middleware.
// Authenticate and atomically claim the call before accepting the upgrade.
export function realtimeRelay(claim = claimRealtimeCall) {
  const websocket: WebSocketHandler<Relay> = {
    data: {} as Relay,
    maxPayloadLength: maxBytes,
    backpressureLimit: maxBytes,
    closeOnBackpressureLimit: true,
    idleTimeout: 120,
    open(peer) {
      const relay = peer.data
      relay.peer = peer
      if (relay.upstream.readyState !== WebSocket.OPEN) return peer.close(1011, "Call ended")
      for (const frame of relay.pending) if (peer.send(frame) === 0) return relay.close()
      relay.pending.length = 0
    },
    message(peer, frame) {
      const { upstream, close } = peer.data
      if (typeof frame !== "string" || upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount > maxBytes) return close()
      try { upstream.send(frame) } catch { close() }
    },
    close(peer) { peer.data.close() },
  }

  async function upgrade(request: Request, server: Server<Relay>) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket required", { status: 426 })
    let call: Claim | Response
    try { call = await claim(request) } catch { return new Response(null, { status: 503 }) }
    if (call instanceof Response) return call
    const { signal, close, connect } = call
    const timeout = setTimeout(close, 12_000)
    request.signal.addEventListener("abort", close, { once: true })
    try {
      if (request.signal.aborted || signal.aborted) throw new Error("Call ended")
      const upstream = await connect()
      if (signal.aborted || upstream.readyState !== WebSocket.OPEN) throw new Error("Call ended")
      const relay: Relay = { upstream, close, pending: [] }
      signal.addEventListener("abort", () => relay.peer?.close(1000, "Call ended"), { once: true })
      upstream.addEventListener("close", close, { once: true })
      upstream.addEventListener("error", close, { once: true })
      upstream.addEventListener("message", ({ data }) => {
        if (typeof data !== "string" || Buffer.byteLength(data) > maxBytes) return close()
        if (relay.peer) {
          if (relay.peer.send(data) === 0) close()
        } else if (relay.pending.length < 8) relay.pending.push(data)
        else close()
      })
      if (server.upgrade(request, { data: relay })) return
      close()
      return new Response(null, { status: 400 })
    } catch {
      close()
      return new Response(null, { status: 502 })
    } finally {
      clearTimeout(timeout)
      request.signal.removeEventListener("abort", close)
    }
  }
  return { websocket, upgrade }
}
