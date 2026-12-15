import { boundedBody } from "../realtime-body"
import { isDeepStrictEqual } from "node:util"
import { liveModel, realtimeModels, standardRealtimeModels } from "../../contracts/catalog"

export type RealtimeSession = Record<string, unknown> & { type: "realtime"; model: string; instructions?: string }
// Provider schemas may be nested, but deeply recursive input must fail before
// serialization, structured cloning or comparison with an issued session.
export function safeDepth(value: unknown, remaining = 32): boolean {
  if (!value || typeof value !== "object") return true
  return remaining > 0 && Object.values(value).every(child => safeDepth(child, remaining - 1))
}

export function validRealtimeSession(value: unknown): value is RealtimeSession {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const session = value as Record<string, unknown>
  if (session.type !== "realtime" || typeof session.model !== "string" || !safeDepth(session) || Buffer.byteLength(JSON.stringify(value)) > 32_000) return false
  const model = session.model.replace(/^codex\//, "")
  if (!realtimeModels.includes(model)) return false
  const keys = ["type", "model", "instructions"]
  if (session.instructions !== undefined && typeof session.instructions !== "string") return false
  if (model === liveModel) {
    keys.push("output_modalities", "initial_items", "delegation", "audio")
    if (session.audio !== undefined) {
      const voice = (session.audio as { output?: { voice?: unknown } } | null)?.output?.voice
      if (typeof voice !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(voice) || !isDeepStrictEqual(session.audio, { output: { voice } })) return false
    }
    if (session.delegation !== undefined) {
      const filler = (session.delegation as { ack_filler?: unknown } | null)?.ack_filler
      if (!isDeepStrictEqual(session.delegation, { type: "client" }) && !(typeof filler === "boolean" && isDeepStrictEqual(session.delegation, { type: "client", ack_filler: filler }))) return false
    }
    if (session.initial_items !== undefined && (!Array.isArray(session.initial_items) || session.initial_items.length > 128 || !session.initial_items.every(validHistoryItem))) return false
    if (session.output_modalities !== undefined && !isDeepStrictEqual(session.output_modalities, ["audio"])) return false
  }
  if (standardRealtimeModels.includes(model)) {
    keys.push("audio", "output_modalities", "max_output_tokens", "tools", "tool_choice", "reasoning", "include", "truncation")
    if (session.tools !== undefined && (!Array.isArray(session.tools) || !session.tools.every(tool => tool?.type === "function"))) return false
  }
  if (model === "skydive") {
    keys.push("prompt", "platform", "reasoning_effort", "drawing")
    if (session.prompt !== undefined && typeof session.prompt !== "string") return false
    if (session.platform !== undefined && session.platform !== "macos") return false
    if (session.drawing !== undefined && typeof session.drawing !== "boolean") return false
    if (session.reasoning_effort !== undefined && (typeof session.reasoning_effort !== "string" || !["none", "xlow", "low", "medium", "high"].includes(session.reasoning_effort))) return false
  }
  return Object.keys(session).every(key => keys.includes(key))
}

function validHistoryItem(item: unknown) {
  const { role, content } = (item ?? {}) as { role?: string; content?: { text?: string }[] }
  if (!role || !["user", "assistant", "developer"].includes(role) || !Array.isArray(content) || typeof content[0]?.text !== "string") return false
  const type = role === "assistant" ? "output_text" : "input_text"
  return isDeepStrictEqual(item, { type: "message", role, content: [{ type, text: content[0].text }] })
}

export function parseRealtimeInput(form: FormData, issued?: Record<string, unknown>) {
  const sdp = form.get("sdp")
  const raw = form.get("session")
  if (typeof sdp !== "string" || !sdp.trim() || Buffer.byteLength(sdp) > 256_000 || form.getAll("sdp").length !== 1 || form.getAll("session").length > 1) return
  let session: unknown = issued
  if (raw !== null) {
    if (typeof raw !== "string" || Buffer.byteLength(raw) > 32_000) return
    try { session = JSON.parse(raw) } catch { return }
  }
  if (!validRealtimeSession(session) || (issued && !isDeepStrictEqual(issued, session))) return
  return { sdp, session }
}

export async function readRealtimeInput(request: Request, issued?: Record<string, unknown>) {
  const type = request.headers.get("content-type") || ""
  const body = await boundedBody(request, 300_000)
  if (!body) return
  if (issued && /^application\/sdp(?:;|$)/i.test(type)) {
    const form = new FormData()
    form.set("sdp", body.toString())
    return parseRealtimeInput(form, issued)
  }
  if (!/^multipart\/form-data;/i.test(type)) return
  const form = await new Response(body, { headers: { "content-type": type } }).formData()
  // Current OpenAI SDKs encode both parts as typed files with an empty filename.
  const offer = form.get("sdp")
  if (offer instanceof Blob && (!offer.type || offer.type.split(";")[0] === "application/sdp") && form.getAll("sdp").length === 1) form.set("sdp", await offer.text())
  const session = form.get("session")
  if (session instanceof Blob && (!session.type || session.type.split(";")[0] === "application/json") && form.getAll("session").length === 1) form.set("session", await session.text())
  return parseRealtimeInput(form, issued)
}
