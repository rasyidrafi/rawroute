import { observeRealtimeFailure } from "./realtime-access"
import { boundedBody } from "../realtime-body"
import type { ProviderApiKey } from "../../contracts/domain"
import { codexLiveHeaders } from "./upstream"

const URL = "https://chatgpt.com/realtime/sd"
const MAX_BYTES = 1024 * 1024

type Dependencies = { headers: typeof codexLiveHeaders; fetch: typeof fetch }

export class SkydiveError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

/** Freefall's Skydive signaling schema; no caller-controlled destination or headers. */
export function createSkydiveAdapter(deps: Dependencies = { headers: codexLiveHeaders, fetch: globalThis.fetch }) {
  return async (account: ProviderApiKey, offer: string, session: Record<string, unknown>, signal: AbortSignal): Promise<{ sdp: string }> => {
    if (signal.aborted) throw new Error("Skydive call cancelled.")
    if (typeof offer !== "string" || !offer.trim() || Buffer.byteLength(offer) > MAX_BYTES) throw new Error("Invalid SDP offer.")
    if (!session || typeof session !== "object" || Array.isArray(session) || Object.keys(session).some(key => !["instructions", "prompt", "reasoning_effort", "platform", "drawing"].includes(key))) throw new Error("Invalid Skydive session.")
    const { instructions, prompt, reasoning_effort: effort, platform, drawing } = session
    if (typeof instructions !== "string" || Buffer.byteLength(instructions) > 64 * 1024 || (prompt !== undefined && (typeof prompt !== "string" || Buffer.byteLength(prompt) > 64 * 1024)) || (effort !== undefined && (typeof effort !== "string" || !["none", "xlow", "low", "medium", "high"].includes(effort))) || (platform !== undefined && platform !== "macos") || (drawing !== undefined && typeof drawing !== "boolean")) throw new Error("Invalid Skydive session.")
    if (!account.accountId) throw new Error("Codex account is unavailable.")
    const headers = await deps.headers(account, account.accountId)
    if (signal.aborted) throw new Error("Skydive call cancelled.")
    if (!headers.authorization || headers["chatgpt-account-id"] !== account.accountId) throw new Error("Codex account is unavailable.")
    const computer: Record<string, unknown> = { platform: "macos", command_extensions: ["hangup"], reasoning_effort: effort ?? "low", timing: { sleep_mode: "relative", client_monotonic: true, client_action_freshness: true } }
    if (drawing) computer.drawing = { supported: ["ink", "annotations.clear"] }
    const upstream: Record<string, unknown> = { type: "skydive", computer, context: instructions }
    if (prompt) upstream.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: prompt }] }]
    const response = await deps.fetch(URL, { method: "POST", headers: { ...headers, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ session: upstream, transport: { type: "webrtc", dcid: 0, sdp: offer } }), redirect: "error", cache: "no-store", signal })
    if (!response.ok) { await observeRealtimeFailure(response, account, "skydive"); throw new SkydiveError(`Skydive call failed (${response.status}).`, response.status) }
    let answer: unknown
    try { answer = JSON.parse((await boundedBody(response, MAX_BYTES))?.toString() ?? "null") }
    catch { throw new Error("Invalid Skydive answer.") }
    const transport = (answer as { transport?: { sdp?: unknown } } | null)?.transport
    if (signal.aborted) throw new Error("Skydive call cancelled.")
    if (!transport || typeof transport.sdp !== "string" || !transport.sdp.trim() || Buffer.byteLength(transport.sdp) > MAX_BYTES) throw new Error("Invalid Skydive answer.")
    return { sdp: transport.sdp }
  }
}

export const createSkydiveCall = createSkydiveAdapter()
