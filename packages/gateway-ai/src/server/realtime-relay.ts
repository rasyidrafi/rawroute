import type { Server, ServerWebSocket, WebSocketHandler } from "bun"
import { createLiveTranslator, type Frame } from "@zenmux/rosetta-ai/realtime"
import { createTranscriptionRelay } from "./gateway/live-transcription"
import { claimRealtimeCall } from "./gateway/realtime"
import { StandardRealtimeSidebandError } from "./codex/realtime"

type Claim = Exclude<Awaited<ReturnType<typeof claimRealtimeCall>>, Response>
type Relay = {
  upstream?: WebSocket
  translator?: ReturnType<typeof createLiveSideband | typeof createTranscriptionRelay>
  close: () => void
  pending: string[]
  peer?: ServerWebSocket<Relay>
  signal: AbortSignal
}
const maxBytes = 1024 * 1024

function parse(data: string): Frame {
  const frame: unknown = JSON.parse(data)
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) throw new Error("Expected an event")
  return frame as Frame
}

function deliver(relay: Relay, data: string) {
  if (relay.signal.aborted) return
  if (Buffer.byteLength(data) > maxBytes) return relay.close()
  if (relay.peer) {
    if (relay.peer.send(data) === 0) relay.close()
  } else if (relay.pending.length < 16) relay.pending.push(data)
  else relay.close()
}

function send(relay: Relay, data: string) {
  const { upstream } = relay
  if (relay.signal.aborted) return
  if (!upstream || upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount + Buffer.byteLength(data) > maxBytes) return relay.close()
  try { upstream.send(data) } catch { relay.close() }
}

function createLiveSideband(options: Parameters<typeof createLiveTranslator>[0]) {
  const translator = createLiveTranslator(options)
  const pendingCalls = new Set<string>()
  let continuationPending = false
  return {
    fromProvider(frame: Frame) {
      const events = translator.fromProvider(frame)
      for (const event of events) {
        if (event.type === "response.function_call_arguments.done" && typeof event.call_id === "string") {
          pendingCalls.add(event.call_id)
        }
      }
      return events
    },
    fromClient(frame: Frame) {
      if (!["conversation.item.create", "input_audio_buffer.append", "response.create"].includes(String(frame.type))) {
        return { upstream: [], downstream: [{ type: "error", error: {
          type: "invalid_request_error", code: "unsupported_event", message: "Unsupported Realtime event.", event_id: frame.event_id,
        } }] }
      }
      if (frame.type === "response.create") {
        if (continuationPending && frame.response === undefined) {
          continuationPending = false
          // The native speakable output already starts the continuation.
          return { upstream: [], downstream: [] }
        }
        const response = frame.response as Frame | undefined
        const instructions = response?.instructions
        const callId = pendingCalls.values().next().value
        if (callId && typeof instructions === "string" && instructions.trim() && Buffer.byteLength(instructions) <= 2000 &&
          response?.tool_choice === "none" && Object.keys(response).length === 2) {
          return translator.fromClient({ type: "speech.append", text: instructions })
        }
        return translator.fromClient(frame)
      }
      const result = translator.fromClient(frame)
      const item = frame.item as Frame | undefined
      if (frame.type === "conversation.item.create" && item?.type === "function_call_output" &&
        typeof item.call_id === "string" && result.upstream.length) {
        pendingCalls.delete(item.call_id)
        continuationPending = true
        if (item.output === '{"status":"superseded"}') return { ...result, upstream: [] }
      }
      return result
    },
  }
}

export function realtimeRelay(claim = claimRealtimeCall) {
  const websocket: WebSocketHandler<Relay> = {
    data: {} as Relay,
    maxPayloadLength: maxBytes,
    backpressureLimit: maxBytes,
    closeOnBackpressureLimit: true,
    idleTimeout: 120,
    sendPings: true,
    open(peer) {
      const relay = peer.data
      relay.peer = peer
      if (relay.signal.aborted || (relay.upstream && relay.upstream.readyState !== WebSocket.OPEN)) return peer.close(1011, "Call ended")
      for (const frame of relay.pending) deliver(relay, frame)
      relay.pending.length = 0
    },
    message(peer, frame) {
      const relay = peer.data
      if (typeof frame !== "string") return relay.close()
      if (!relay.upstream) return deliver(relay, JSON.stringify({ type: "error", error: { message: "Use the WebRTC data channel for events." } }))
      if (!relay.translator) return send(relay, frame)
      try {
        const mapped = relay.translator.fromClient(parse(frame))
        for (const event of mapped.upstream) send(relay, JSON.stringify(event))
        for (const event of mapped.downstream) deliver(relay, JSON.stringify(event))
      } catch { deliver(relay, JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Invalid realtime event." } })) }
    },
    close(peer) { peer.data.close() },
  }

  async function upgrade(request: Request, server: Server<Relay>) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket required", { status: 426 })
    const protocols = request.headers.get("sec-websocket-protocol")?.split(",").map(part => part.trim())
    if (protocols && !protocols.includes("realtime")) return new Response(null, { status: 400 })
    let call: Claim | Response
    try { call = await claim(request) } catch { return new Response(null, { status: 503 }) }
    if (call instanceof Response) return call
    const { signal, close, connect } = call
    const timeout = setTimeout(close, 12_000)
    request.signal.addEventListener("abort", close, { once: true })
    try {
      if (request.signal.aborted || signal.aborted) throw new Error("Call ended")
      const upstream = await connect()
      if (signal.aborted || (upstream && upstream.readyState !== WebSocket.OPEN)) throw new Error("Call ended")
      // WebRTC bootstrap already configured V3. Do not send another session.update.
      const translator = call.transcription ? createTranscriptionRelay() : call.translate ? createLiveSideband(call.translate) : undefined
      const relay: Relay = { upstream, close, signal, translator, pending: [] }
      signal.addEventListener("abort", () => relay.peer?.close(1000, "Call ended"), { once: true })
      upstream?.addEventListener("close", close, { once: true })
      upstream?.addEventListener("error", close, { once: true })
      upstream?.addEventListener("message", ({ data }) => {
        if (typeof data !== "string" || Buffer.byteLength(data) > maxBytes) return close()
        if (!translator) return deliver(relay, data)
        try {
          for (const event of translator.fromProvider(parse(data))) {
            deliver(relay, JSON.stringify(event))
            if (event.type === "session.closed") close()
          }
        } catch { close() }
      })
      if (call.initial) {
        const update = { type: "session.update", session: call.initial }
        const frames = translator ? translator.fromClient(update).upstream : [update]
        for (const frame of frames) send(relay, JSON.stringify(frame))
      }
      // Never echo the credential offered as a browser subprotocol.
      const headers = protocols ? { "Sec-WebSocket-Protocol": "realtime" } : undefined
      if (server.upgrade(request, { data: relay, headers })) return
      close()
      return new Response(null, { status: 400 })
    } catch (error) {
      close()
      if (error instanceof StandardRealtimeSidebandError) return Response.json({ error: { type: "server_error", code: "realtime_sideband_unavailable", message: error.message } }, { status: 502 })
      return new Response(null, { status: 502 })
    } finally {
      clearTimeout(timeout)
      request.signal.removeEventListener("abort", close)
    }
  }
  return { websocket, upgrade }
}
