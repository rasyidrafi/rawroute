import { boundedBody } from "../realtime-body"
import { isDeepStrictEqual } from "node:util"
import { isStandardRealtimeModel, liveDelegationTool, liveInputTranscriptionModel, liveModel, realtimeModels } from "../../contracts/catalog"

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
  if (!realtimeModels.includes(model) && !isStandardRealtimeModel(model)) return false
  if (session.instructions !== undefined && typeof session.instructions !== "string") return false
  // Standard Realtime sessions pass through with the OpenAI session shape;
  // only the fixed Live and Skydive sessions are restricted to known keys.
  if (isStandardRealtimeModel(model)) {
    return session.tools === undefined || (Array.isArray(session.tools) && session.tools.every(tool => record(tool)))
  }
  const keys = ["type", "model", "instructions"]
  if (model === liveModel) {
    keys.push("output_modalities", "audio", "tools", "tool_choice", "initial_items")
    if (session.initial_items !== undefined && (!Array.isArray(session.initial_items) || session.initial_items.length > 128 || !session.initial_items.every(value => {
      const item = record(value)
      if (!item || !isDeepStrictEqual(Object.keys(item).sort(), ["content", "role", "type"]) || item.type !== "message" || (item.role !== "user" && item.role !== "assistant") || !Array.isArray(item.content) || item.content.length !== 1) return false
      const content = record(item.content[0])
      return !!content && isDeepStrictEqual(Object.keys(content).sort(), ["text", "type"]) && typeof content.text === "string" && content.type === (item.role === "assistant" ? "output_text" : "input_text")
    }))) return false
    const audio = record(session.audio)
    const input = { transcription: { model: liveInputTranscriptionModel } }
    const voice = record(audio?.output)?.voice
    if (session.audio !== undefined && !isDeepStrictEqual(audio, { input }) &&
      !(typeof voice === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(voice) &&
        (isDeepStrictEqual(audio, { output: { voice } }) ||
          isDeepStrictEqual(audio, { input, output: { voice } })))) return false
    if ((session.tool_choice !== undefined && session.tool_choice !== "auto") || invalidLiveTools(session)) return false
    if (session.output_modalities !== undefined && !isDeepStrictEqual(session.output_modalities, ["audio"])) return false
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

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>
}

function validLiveTool(value: unknown): boolean {
  const tool = record(value)
  const parameters = record(tool?.parameters)
  const properties = record(parameters?.properties)
  const task = record(properties?.task)
  if (!tool || !parameters || !properties || !task) return false
  const { description, ...toolShape } = tool
  const { description: taskDescription, ...taskShape } = task
  return (description === undefined || typeof description === "string") &&
    (taskDescription === undefined || typeof taskDescription === "string") &&
    isDeepStrictEqual({
      ...toolShape,
      parameters: { ...parameters, properties: { ...properties, task: taskShape } },
    }, liveDelegationTool)
}

export function invalidLiveTools(value: unknown) {
  const session = record(value)
  return session?.type === "realtime" && typeof session.model === "string" &&
    session.model.replace(/^codex\//, "") === liveModel &&
    (!Array.isArray(session.tools) || session.tools.length !== 1 || !validLiveTool(session.tools[0]))
}

export class LiveToolsError extends Error {}

export function liveToolsFailure() {
  return Response.json({ error: {
    type: "invalid_request_error", param: "tools",
    message: "Codex Live requires exactly one delegate_task function with a required string task and additionalProperties set to false.",
  } }, { status: 400 })
}

export function offersDataChannel(sdp: string) {
  return /^m=application[ \t]+[1-9]\d*(?:\/\d+)?[ \t]/im.test(sdp)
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
  if (!safeDepth(session)) return
  if (invalidLiveTools(session)) throw new LiveToolsError()
  if (!validRealtimeSession(session) || (issued && !isDeepStrictEqual(issued, session))) return
  if (session.model.replace(/^codex\//, "") === liveModel && /^m=application\b/im.test(sdp)) return
  return { sdp, session }
}

export async function readRealtimeInput(request: Request, issued?: Record<string, unknown>) {
  const type = request.headers.get("content-type") || ""
  const body = await boundedBody(request, 300_000)
  if (!body) return
  if (/^application\/sdp(?:;|$)/i.test(type)) {
    const form = new FormData()
    form.set("sdp", body.toString())
    if (issued) return parseRealtimeInput(form, issued)
    // Standard server-side WebRTC calls carry only the SDP and ?model=.
    const model = new URL(request.url).searchParams.get("model")
    if (!model) return
    return parseRealtimeInput(form, { type: "realtime", model })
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
