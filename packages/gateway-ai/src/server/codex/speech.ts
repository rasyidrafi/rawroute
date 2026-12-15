import type { ProviderApiKey } from "../../contracts/domain"
import { boundedBody } from "../realtime-body"
import { fetchCodexAccount } from "./upstream"

const MAX_REQUEST_BYTES = 32 * 1024
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

function error(message: string, status = 400) {
  return Response.json({ error: { message } }, { status })
}

export function createSpeaker(fetchAccount: typeof fetchCodexAccount = fetchCodexAccount) {
  return async function speak(request: Request, account: ProviderApiKey): Promise<Response> {
    if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") || "")) return error("Expected application/json.")
    let bytes: Buffer | undefined
    try { bytes = await boundedBody(request, MAX_REQUEST_BYTES) } catch { return error("Unable to read request body.") }
    if (!bytes) return error("Request body is missing or too large.", 413)
    let body: unknown
    try { body = JSON.parse(bytes.toString()) } catch { return error("Invalid JSON body.") }
    if (!body || typeof body !== "object" || Array.isArray(body)) return error("Expected a JSON object.")
    const data = body as Record<string, unknown>
    const allowed = new Set(["model", "input", "voice", "language", "speed", "response_format"])
    if (Object.keys(data).some(key => !allowed.has(key))) return error("Unsupported speech option.")
    if (data.model !== "codex-speech" && data.model !== "codex/codex-speech") return error("Unsupported speech model.")
    if (typeof data.input !== "string" || !data.input.trim() || data.input.length > 4096) return error("Input must be a non-empty string of at most 4096 characters.")
    if (data.voice !== undefined && data.voice !== "default") return error("Only the default voice is supported.")
    if (typeof data.language !== "string" || !data.language.trim() || data.language.length > 100) return error("A language is required.")
    if (data.speed !== undefined && (typeof data.speed !== "number" || !Number.isFinite(data.speed) || data.speed < 0.25 || data.speed > 4)) return error("Speed must be between 0.25 and 4.")
    if (data.response_format !== undefined && data.response_format !== "mp3") return error("Only MP3 output is supported.")
    if (!account.accountId) return error("Codex account is unavailable.", 502)
    let response: Response
    try {
      response = await fetchAccount(account, "https://chatgpt.com/backend-api/pronunciation/synthesize?format=mp3", {
        method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ text: data.input, pronunciation_language: data.language.trim(), speed: data.speed ?? 1 }),
        signal: request.signal, redirect: "error",
      }, undefined, undefined, account.accountId)
    } catch { return error("Speech request failed.", 502) }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return error("Speech upstream failed.", response.status >= 400 && response.status <= 599 ? response.status : 502)
    }
    let result: Buffer | undefined
    try { result = await boundedBody(response, MAX_RESPONSE_BYTES) } catch { return error("Invalid speech response.", 502) }
    if (!result) return error("Invalid speech response.", 502)
    if (response.headers.get("content-type")?.split(";")[0] === "audio/mpeg" && result.length > 2 &&
      (result.subarray(0, 3).toString() === "ID3" || (result[0] === 255 && (result[1]! & 224) === 224))) {
      return new Response(new Uint8Array(result), { headers: { "content-type": "audio/mpeg" } })
    }
    try {
      const payload: unknown = JSON.parse(result.toString())
      if (!payload || typeof payload !== "object" || !("base64" in payload) || !("contentType" in payload) ||
        typeof payload.base64 !== "string" || payload.contentType !== "audio/mpeg" ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(payload.base64) || !payload.base64) return error("Invalid speech response.", 502)
      const audio = Buffer.from(payload.base64, "base64")
      if (audio.toString("base64") !== payload.base64) return error("Invalid speech response.", 502)
      return new Response(audio, { headers: { "content-type": "audio/mpeg" } })
    } catch { return error("Invalid speech response.", 502) }
  }
}

export async function speak(request: Request, account: ProviderApiKey): Promise<Response> {
  return createSpeaker()(request, account)
}
