import { decodePayload, takeSseEvent } from "@zenmux/rosetta-ai/rawroute"
import { record } from "../../contracts/request-transforms"

type Payload = Record<string, unknown>

// Muse Ember can return a bare function name even when the declaration on the
// wire was namespaced. Only restore it when the effective request proves an
// unambiguous MCP identity; never infer from history or the response's tool list.
export function museToolNamespaces(payload: Payload) {
  if (payload.model !== "muse-ember-1-1" && payload.model !== "muse-ember-1.1") return
  if (!Array.isArray(payload.tools)) return
  const choice = payload.tool_choice
  if (choice != null && choice !== "auto" && choice !== "required") return

  const seen = new Set<string>()
  const namespaces = new Map<string, string>()
  function add(name: unknown, namespace?: string) {
    if (typeof name !== "string" || !name) return
    if (seen.has(name)) namespaces.delete(name)
    else if (namespace) namespaces.set(name, namespace)
    seen.add(name)
  }
  for (const tool of payload.tools) {
    if (!record(tool)) continue
    if (tool.type === "namespace" && typeof tool.name === "string" && Array.isArray(tool.tools)) {
      for (const member of tool.tools) {
        if (!record(member)) continue
        add(member.name, member.type === "function" && tool.name.startsWith("mcp__") ? tool.name : undefined)
      }
    } else add(tool.name)
  }
  if (!namespaces.size) return

  function restore(call: unknown) {
    if (!record(call) || typeof call.name !== "string" || (call.namespace != null && call.namespace !== "")) return false
    const namespace = namespaces.get(call.name)
    if (!namespace) return false
    call.namespace = namespace
    return true
  }
  function response(value: Payload) {
    let changed = false
    if (Array.isArray(value.output)) {
      for (const item of value.output) {
        if (record(item) && item.type === "function_call" && restore(item)) changed = true
      }
    }
    return changed
  }
  function streamEvent(value: Payload, event: string) {
    const type = value.type ?? event
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      return record(value.item) && value.item.type === "function_call" && restore(value.item)
    }
    if (type === "response.function_call_arguments.done") return restore(value)
    return typeof type === "string" && type.startsWith("response.") && record(value.response) && response(value.response)
  }
  function stream(source: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    let buffer = ""
    let trailingCR = false
    function drain(controller: TransformStreamDefaultController<Uint8Array>) {
      while (true) {
        const next = takeSseEvent(buffer)
        if (!next.consumed) break
        buffer = next.rest
        const payload = next.event && decodePayload(next.event.data)
        let frame = next.frame!
        if (payload && next.event && streamEvent(payload, next.event.event)) {
          // Keep event names, ids, comments, retry settings and frame boundaries.
          let first = true
          frame = frame.replace(/^data:[^\r\n]*(\r\n|\r|\n)?/gm, (_line, ending: string) => {
            if (!first) return ""
            first = false
            return `data: ${JSON.stringify(payload)}${ending ?? ""}`
          })
        }
        controller.enqueue(encoder.encode(frame))
      }
    }
    return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const text = decoder.decode(chunk, { stream: true })
        if (!text) return
        buffer += text
        // Don't rescan a growing data line on every chunk. A pending CR
        // can complete a separator even when the new text has no newline.
        const check = trailingCR || /[\r\n]/.test(text)
        trailingCR = text.endsWith("\r")
        if (!check) return
        drain(controller)
      },
      flush(controller) {
        // Let the SSE parser resolve a final bare CR without adding a delimiter.
        buffer += decoder.decode() + "\0"
        drain(controller)
        if (buffer.length > 1) controller.enqueue(encoder.encode(buffer.slice(0, -1)))
      },
    }))
  }
  return { response, stream }
}
