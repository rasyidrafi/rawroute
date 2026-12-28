import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { responseReferences, takeSseEvent } from "@zenmux/rosetta-ai/rawroute"
import type { ResolvedGatewayModel } from "./model-resolution"

const prefix = "resp_rr_"
const defaultTtlMs = 30 * 60_000
const maxTurns = 512
const maxCacheBytes = 32 * 1024 * 1024
const maxTurnBytes = 2 * 1024 * 1024
const maxFrameLength = 4 * 1024 * 1024
const encoder = new TextEncoder()
type Json = Record<string, unknown>
type Entry = { caller: string; route: string; history: Json[]; bytes: number; expires: number }
export type ContinuationState = { caller: string; parent?: string; entry?: Entry; store: boolean }

function object(value: unknown): Json | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined
}

// History consists of parsed JSON items. Count only the appended array, dropping
// its brackets and adding a comma when the existing array isn't empty ([]).
function appendedBytes(bytes: number, items: Json[]) {
  if (!items.length) return bytes
  return bytes + Buffer.byteLength(JSON.stringify(items)) - 2 + (bytes > 2 ? 1 : 0)
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

export function responseRouteScope(model: ResolvedGatewayModel, member?: string) {
  const upstream = model.upstream
  return fingerprint([member, model.providerId, model.providerModelId, model.pricingGatewayModelId, model.upstreamModel,
    model.upstreamProtocol, model.shared?.id, model.shared?.ownerWorkspaceId, upstream?.baseUrl, upstream?.authType, upstream?.headers])
}

function missing() {
  return Response.json({ error: { type: "invalid_request_error", code: "previous_response_not_found", param: "previous_response_id", message: "Previous response not found. Resend the full input." } }, { status: 404, headers: { "cache-control": "no-store", "x-rawroute-combo-terminal": "1" } })
}

function unsupported(message: string) {
  return Response.json({ error: { type: "invalid_request_error", code: "unsupported_response_state", message } }, { status: 400, headers: { "cache-control": "no-store", "x-rawroute-combo-terminal": "1" } })
}

export function responseStateMissing() { return missing() }

function ttlMs() {
  const configured = Number(process.env.RAWROUTE_RESPONSE_STATE_TTL_SECONDS)
  return Number.isSafeInteger(configured) && configured > 0 && configured <= 3600 ? configured * 1000 : defaultTtlMs
}

function isReplayable(item: Json | undefined) {
  if (!item || typeof item.type !== "string" || (item.status != null && item.status !== "completed")) return false
  if (item.type !== "function_call" && item.type !== "custom_tool_call") return true
  if (typeof item.call_id !== "string" || typeof item.name !== "string") return false
  if (item.type === "custom_tool_call") return typeof item.input === "string"
  if (typeof item.arguments !== "string") return false
  try { JSON.parse(item.arguments); return true } catch { return false }
}

function replayChatInput(history: Json[]) {
  const custom = new Map<string, Json>()
  const input = history.map(item => {
    if (item.type !== "custom_tool_call" || typeof item.call_id !== "string") return item
    custom.set(item.call_id, item)
    // The existing converter can place function calls in assistant messages;
    // restore the Chat custom call shape after it has grouped the role items.
    return { ...item, type: "function_call", arguments: "{}" }
  })
  return { input, finalize(payload: Json) {
    if (!Array.isArray(payload.messages)) return
    const messages: unknown[] = []
    let reasoning = ""
    for (const value of payload.messages) {
      const message = object(value)
      if (message?.role === "assistant" && typeof message.reasoning_content === "string" && message.content == null && message.tool_calls == null) {
        reasoning += message.reasoning_content
        continue
      }
      if (reasoning) {
        if (message?.role === "assistant") message.reasoning_content = reasoning + (message.reasoning_content ?? "")
        else messages.push({ role: "assistant", content: "", reasoning_content: reasoning })
        reasoning = ""
      }
      if (message?.role === "assistant" && Array.isArray(message.tool_calls)) {
        message.tool_calls = message.tool_calls.map(value => {
          const call = object(value)
          const id = call?.id
          const original = typeof id === "string" ? custom.get(id) : undefined
          return original ? { id, type: "custom", custom: { name: original.name, input: original.input } } : value
        })
      }
      messages.push(value)
    }
    if (reasoning) messages.push({ role: "assistant", content: "", reasoning_content: reasoning })
    payload.messages = messages
  } }
}

export class ResponseStateCache {
  private readonly entries = new Map<string, Entry>()
  private bytes = 0
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly now = Date.now, private readonly ttl = ttlMs()) {}

  private remove(id: string) {
    const item = this.entries.get(id)
    if (!item) return
    this.bytes -= item.bytes
    this.entries.delete(id)
  }

  private prune() {
    const now = this.now()
    for (const [id, item] of this.entries) if (item.expires <= now) this.remove(id)
  }

  private schedule() {
    if (this.timer) return
    const oldest = this.entries.values().next().value
    if (!oldest) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.prune()
      this.schedule()
    }, Math.max(1, oldest.expires - this.now()))
    this.timer.unref?.()
  }

  resolve(payload: Json, scope: { workspaceId: string; keyId: string; model: string }): ContinuationState | Response | undefined {
    const parent = payload.previous_response_id
    const store = payload.store === true
    if (!store && !(typeof parent === "string" && parent.startsWith(prefix))) return
    const caller = fingerprint([scope.workspaceId, scope.keyId, scope.model])
    let entry: Entry | undefined
    if (parent != null) {
      if (typeof parent !== "string" || parent.length > 64) return missing()
      entry = this.entries.get(parent)
      if (entry && entry.expires <= this.now()) { this.remove(parent); entry = undefined }
      if (!entry || entry.caller !== caller) return missing()
    }
    if (payload.conversation != null || payload.background === true ||
      responseReferences(payload.input).length > 0) {
      return unsupported("RawRoute response state does not support conversation, item_reference or background requests.")
    }
    return { caller, ...(entry && typeof parent === "string" ? { entry, parent } : {}), store }
  }

  prepare(state: ContinuationState, route: string, payload: Json, chat = false) {
    if (state.entry && state.entry.route !== route) return missing()
    const input = typeof payload.input === "string"
      ? [{ role: "user", content: payload.input }]
      : payload.input == null ? [] : Array.isArray(payload.input) ? payload.input.map(object) : [undefined]
    if (input.some(item => !item)) return unsupported("Response state requires text or an array of input items.")
    const history = [...(state.entry?.history ?? []), ...input as Json[]]
    const adaptation = chat ? replayChatInput(history) : undefined
    const upstream: Json = { ...payload, input: adaptation?.input ?? history, store: false }
    delete upstream.previous_response_id
    const bytes = state.store ? appendedBytes(state.entry?.bytes ?? 2, input as Json[]) : undefined
    return { upstream, finalize: adaptation?.finalize, output: this.capture(state, route, history, bytes) }
  }

  private capture(state: ContinuationState, route: string, input: Json[], inputBytes: number | undefined) {
    const id = prefix + crypto.randomUUID()
    const canStore = inputBytes !== undefined && inputBytes <= maxTurnBytes
    const save = (response: Json): boolean => {
      if (!canStore || response.status !== "completed" || response.error != null || response.incomplete_details != null || !Array.isArray(response.output)) return false
      const output = response.output.map(object)
      if (!output.every(isReplayable)) return false
      const bytes = appendedBytes(inputBytes, output as Json[])
      if (bytes > maxTurnBytes) return false
      // Keep opaque reasoning and item IDs paired with the original tool calls.
      const history = [...input, ...output as Json[]]
      this.prune()
      this.entries.set(id, { caller: state.caller, route, history, bytes, expires: this.now() + this.ttl })
      this.bytes += bytes
      while (this.entries.size > maxTurns || this.bytes > maxCacheBytes) {
        const oldest = this.entries.keys().next().value
        if (oldest === undefined) break
        this.remove(oldest)
      }
      this.schedule()
      return true
    }
    const rewrite = (response: Json, store: boolean) => ({ ...response, id, store, previous_response_id: state.parent ?? null })
    const render = (event: string, data: Json) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`
    return {
      json(raw: Uint8Array<ArrayBuffer>) {
        let response: Json | undefined
        try { response = object(JSON.parse(new TextDecoder().decode(raw))) } catch { return raw }
        if (response?.object !== "response" || typeof response.id !== "string") return raw
        return encoder.encode(JSON.stringify(rewrite(response, save(response))))
      },
      stream(source: ReadableStream<Uint8Array>) {
        let pending = ""
        let terminal: { event: string; data: Json; response: Json } | undefined
        let invalid = false
        let ended = false
        let terminalTail = ""
        let upstreamId: string | undefined
        const openTools = new Set<string>()
        const decoder = new TextDecoder("utf-8", { fatal: true })
        const consume = (controller: TransformStreamDefaultController<Uint8Array>, final = false) => {
          for (;;) {
            const frame = takeSseEvent(pending, final)
            if (!frame.consumed) break
            pending = frame.rest
            if ((frame.frame?.length ?? 0) > maxFrameLength) throw new Error("Responses event exceeds gateway state framing limit.")
            const event = frame.event
            const hold = terminal !== undefined
            const write = (text: string, terminal = hold) => {
              if (!terminal) controller.enqueue(encoder.encode(text))
              else {
                terminalTail += text
                if (terminalTail.length > maxFrameLength) throw new Error("Responses terminal events exceed gateway state framing limit.")
              }
            }
            if (!event || event.data.trim() === "[DONE]") {
              if (event) ended = true
              write(frame.frame ?? "")
              continue
            }
            let data: Json | undefined
            try { data = object(JSON.parse(event.data)) } catch { /* Mark malformed below. */ }
            if (!data || typeof data.type !== "string" || (event.event && event.event !== data.type)) {
              invalid = true
              write(frame.frame ?? "")
              continue
            }
            const failed = ["error", "response.failed", "response.incomplete", "response.cancelled", "response.canceled"].includes(data.type) || data.error != null
            if (ended || terminal || failed) invalid = true
            const item = object(data.item)
            if (item?.type === "function_call" || item?.type === "custom_tool_call") {
              if (typeof item.id !== "string" || openTools.size >= 2048) invalid = true
              else if (data.type === "response.output_item.added") openTools.add(item.id)
              else if (data.type === "response.output_item.done") openTools.delete(item.id)
            }
            const response = object(data.response)
            if (response) {
              if (typeof response.id !== "string" || (upstreamId !== undefined && response.id !== upstreamId)) invalid = true
              else upstreamId = response.id
              data.response = rewrite(response, canStore && !failed)
            } else if (data.type === "response.completed") invalid = true
            if (typeof data.response_id === "string") {
              if (upstreamId !== undefined && data.response_id !== upstreamId && data.response_id !== id) invalid = true
              data.response_id = id
            }
            if (!terminal && data.type === "response.completed" && response) terminal = { event: event.event, data, response }
            else write(render(event.event, data))
          }
          if (pending.length > maxFrameLength) throw new Error("Responses event exceeds gateway state framing limit.")
        }
        return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) { pending += decoder.decode(chunk, { stream: true }); consume(controller) },
          flush(controller) {
            pending += decoder.decode()
            consume(controller, true)
            if (pending.length) invalid = true
            // Commit or reject state before exposing the terminal event to clients.
            if (terminal) {
              const stored = !!upstreamId && !invalid && !openTools.size && save(terminal.response)
              terminal.data.response = rewrite(terminal.response, stored)
              controller.enqueue(encoder.encode(render(terminal.event, terminal.data)))
            }
            if (terminalTail || pending) controller.enqueue(encoder.encode(terminalTail + pending))
          },
        }))
      },
    }
  }
}

export const responseState = new ResponseStateCache()
