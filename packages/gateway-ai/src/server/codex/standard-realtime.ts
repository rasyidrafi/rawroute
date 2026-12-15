import { liveTranscriptionModel } from "../../contracts/catalog"
import type { ProviderApiKey } from "../../contracts/domain"
import { codexLiveHeaders } from "./upstream"

type Dependencies = { headers: typeof codexLiveHeaders; socket: (url: string, headers: Record<string, string>) => WebSocket }
const defaults: Dependencies = { headers: codexLiveHeaders, socket: (url, headers) => new (WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket)(url, { headers }) }

/** Direct standard Realtime over Codex OAuth, following CLIProxyAPI's direct relay. */
export function createStandardRealtimeAdapter(deps: Dependencies = defaults) {
  return async (account: ProviderApiKey, model: string, signal: AbortSignal, onSocket?: (socket: WebSocket) => void): Promise<WebSocket> => {
    if (signal.aborted) throw new Error("Realtime connection cancelled.")
    const transcription = model === liveTranscriptionModel
    if (!transcription && (typeof model !== "string" || !/^gpt-realtime(?:-[a-z0-9.]+)*$/.test(model) || model.length > 128)) throw new Error("Invalid realtime model.")
    if (!account.accountId) throw new Error("Codex account is unavailable.")
    const headers = await deps.headers(account, account.accountId)
    if (signal.aborted) throw new Error("Realtime connection cancelled.")
    if (!headers.authorization || headers["chatgpt-account-id"] !== account.accountId) throw new Error("Codex account is unavailable.")
    const query = transcription ? "intent=transcription" : `model=${encodeURIComponent(model)}`
    const ws = deps.socket(`wss://api.openai.com/v1/realtime?${query}`, { ...headers, originator: "Codex Desktop" })
    onSocket?.(ws)
    return await new Promise<WebSocket>((resolve, reject) => {
      let settled = false
      const close = () => { try { ws.close() } catch { /* already closed */ } }
      const abort = () => { close(); if (!settled) { settled = true; reject(new Error("Realtime connection cancelled.")) } }
      const cleanup = () => signal.removeEventListener("abort", abort)
      signal.addEventListener("abort", abort, { once: true })
      ws.addEventListener("open", () => { if (!settled) { settled = true; resolve(ws) } }, { once: true })
      ws.addEventListener("error", () => { if (!settled) { settled = true; cleanup(); close(); reject(new Error("Realtime connection failed.")) } }, { once: true })
      ws.addEventListener("close", () => { cleanup(); if (!settled) { settled = true; reject(new Error("Realtime connection closed.")) } }, { once: true })
      if (signal.aborted) abort()
    })
  }
}

export const openStandardRealtime = createStandardRealtimeAdapter()
