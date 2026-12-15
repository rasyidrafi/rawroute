import type { ProviderApiKey } from "../../contracts/domain"
import { boundedBody } from "../realtime-body"
import { fetchCodexAccount } from "./upstream"

const MAX_REQUEST_BYTES = 26 * 1024 * 1024
const MAX_RESPONSE_BYTES = 64 * 1024

function error(message: string, status = 400) {
  return Response.json({ error: { message } }, { status })
}

function audioFormat(file: File): [string, string] | undefined {
  const mime = file.type.toLowerCase().split(";")[0]!.trim()
  const types: Record<string, [string, string]> = {
    "audio/wav": ["audio/wav", "wav"], "audio/x-wav": ["audio/wav", "wav"], "audio/wave": ["audio/wav", "wav"],
    "audio/mpeg": ["audio/mpeg", "mp3"], "audio/mp3": ["audio/mpeg", "mp3"],
    "audio/mp4": ["audio/mp4", "m4a"], "audio/m4a": ["audio/mp4", "m4a"], "audio/x-m4a": ["audio/mp4", "m4a"],
    "audio/webm": ["audio/webm", "webm"], "audio/ogg": ["audio/ogg", "ogg"], "audio/opus": ["audio/ogg", "ogg"],
  }
  if (types[mime]) return types[mime]
  if (mime.startsWith("audio/")) return
  const extension = file.name.toLowerCase().split(".").pop()
  const extensions: Record<string, [string, string]> = {
    wav: ["audio/wav", "wav"], wave: ["audio/wav", "wav"], mp3: ["audio/mpeg", "mp3"], mpga: ["audio/mpeg", "mp3"],
    m4a: ["audio/mp4", "m4a"], mp4: ["audio/mp4", "m4a"], webm: ["audio/webm", "webm"],
    ogg: ["audio/ogg", "ogg"], oga: ["audio/ogg", "ogg"], opus: ["audio/ogg", "ogg"],
  }
  return extension && file.name.includes(".") ? extensions[extension] : undefined
}

export function createTranscriber(fetchAccount: typeof fetchCodexAccount = fetchCodexAccount) {
  return async function transcribe(request: Request, account: ProviderApiKey): Promise<Response> {
    const contentType = request.headers.get("content-type") || ""
    if (!/^multipart\/form-data\s*;/i.test(contentType)) return error("Expected multipart/form-data.")
    let bytes: Buffer | undefined
    try { bytes = await boundedBody(request, MAX_REQUEST_BYTES) } catch { return error("Unable to read request body.") }
    if (!bytes) return error("Request body is missing or too large.", 413)
    let form: FormData
    try { form = await new Response(new Uint8Array(bytes), { headers: { "content-type": contentType } }).formData() } catch { return error("Invalid multipart form.") }
    const allowed = new Set(["model", "file", "language", "languages[]", "response_format"])
    const seen = new Set<string>()
    for (const [key, value] of form) {
      // T3 sends repeated vocabulary hints. Codex accepts only audio and a single language.
      if (key === "keywords[]" && typeof value === "string") continue
      const field = key === "languages[]" ? "language" : key
      if (!allowed.has(key) || seen.has(field)) return error(`Unsupported or repeated field: ${key}.`)
      seen.add(field)
    }
    const model = form.get("model")
    if (model !== "codex-transcribe" && model !== "codex/codex-transcribe") return error("Unsupported transcription model.")
    const file = form.get("file")
    if (!(file instanceof File) || !file.size) return error("A non-empty audio file is required.")
    const format = audioFormat(file)
    if (!format) return error("Unsupported audio format.")
    const language = form.get("language") ?? form.get("languages[]")
    if (language !== null && (typeof language !== "string" || language.length > 100)) return error("Invalid language.")
    const responseFormat = form.get("response_format")
    if (responseFormat !== null && responseFormat !== "json" && responseFormat !== "text") return error("Unsupported response format.")
    const upstreamForm = new FormData()
    upstreamForm.set("file", new File([file], `audio.${format[1]}`, { type: format[0] }))
    if (typeof language === "string" && language.trim()) upstreamForm.set("language", language.trim())
    if (!account.accountId) return error("Codex account is unavailable.", 502)
    let response: Response
    try {
      response = await fetchAccount(account, "https://chatgpt.com/backend-api/transcribe", {
        method: "POST", body: upstreamForm, headers: { accept: "application/json" }, signal: request.signal, redirect: "error",
      }, undefined, undefined, account.accountId)
    } catch { return error("Transcription request failed.", 502) }
    let body: Buffer | undefined
    try { body = await boundedBody(response, MAX_RESPONSE_BYTES) } catch { return error("Invalid transcription response.", 502) }
    if (!response.ok) return error("Transcription upstream failed.", response.status >= 400 && response.status <= 599 ? response.status : 502)
    if (!body) return error("Invalid transcription response.", 502)
    try {
      const result: unknown = JSON.parse(body.toString())
      if (!result || typeof result !== "object" || !("text" in result) || typeof result.text !== "string") return error("Invalid transcription response.", 502)
      return responseFormat === "text" ? new Response(result.text, { headers: { "content-type": "text/plain; charset=utf-8" } }) : Response.json({ text: result.text })
    } catch { return error("Invalid transcription response.", 502) }
  }
}

export async function transcribe(request: Request, account: ProviderApiKey): Promise<Response> {
  return createTranscriber()(request, account)
}
