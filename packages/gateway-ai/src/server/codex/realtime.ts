import { observeRealtimeFailure } from "./realtime-access"
import { boundedBody } from "../realtime-body"
import { isStandardRealtimeModel, liveModel } from "../../contracts/catalog"
import type { ProviderApiKey } from "../../contracts/domain"
import { CodexAccountUnavailableError, CodexLiveHangupError, codexLiveHeaders, fetchCodexAccount, hangupCodexLiveCall, prepareCodexAccount } from "./upstream"

const CALL_URL = "https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas"
const STANDARD_SIDEBAND_URL = "wss://api.openai.com/v1/realtime?call_id="
const SIDEBAND_URL = "wss://api.openai.com/v1/live/"
const MAX_SDP_BYTES = 1024 * 1024

export class CodexLiveError extends Error {
  constructor(message: string, readonly status = 502, readonly terminate?: () => Promise<boolean>) { super(message) }
}

export class StandardRealtimeSidebandError extends Error {
  constructor() { super("Realtime sideband is unavailable. Use the WebRTC data channel or a direct WebSocket.") }
}

type LiveDependencies = {
  prepare: typeof prepareCodexAccount
  fetch: typeof fetchCodexAccount
  headers: typeof codexLiveHeaders
  hangup: typeof hangupCodexLiveCall
  standardFetch?: typeof fetch
  socket: (url: string, headers: Record<string, string>) => WebSocket
}

const defaults: LiveDependencies = {
  prepare: prepareCodexAccount,
  fetch: fetchCodexAccount,
  headers: codexLiveHeaders,
  hangup: hangupCodexLiveCall,
  socket: (url, headers) => new (WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket)(url, { headers }),
}

/** The dependency argument supports isolated transport tests; production uses fixed upstreams. */
export function createCodexLiveAdapter(dependencies: LiveDependencies = defaults) {
  return async function createCodexLiveCall(account: ProviderApiKey, offer: string, instructions: string, signal: AbortSignal, session: Record<string, unknown> = {}): Promise<{ sdp: string; connect: () => Promise<WebSocket>; terminate: () => Promise<boolean> }> {
    if (signal.aborted) throw new CodexLiveError("Live call was cancelled.", 503)
    if (!offer.trim() || Buffer.byteLength(offer) > MAX_SDP_BYTES) throw new CodexLiveError("Invalid SDP offer.", 400)
    const prepared = await dependencies.prepare(account)
    const accountId = prepared.account.accountId
    if (!accountId || !account.accountId || accountId !== account.accountId || signal.aborted) throw new CodexLiveError("Codex account is unavailable.", 503)
    let pinnedHeaders: Record<string, string> | undefined
    const rememberHeaders = (headers: Record<string, string>) => {
      if (headers["chatgpt-account-id"] !== accountId || !headers.authorization) throw new Error("Codex account identity changed.")
      pinnedHeaders = { ...headers }
      return headers
    }
    const model = typeof session.model === "string" ? session.model.replace(/^codex\//, "") : liveModel
    const standard = isStandardRealtimeModel(model)
    if (!standard && model !== liveModel) throw new CodexLiveError("Invalid realtime model.", 400)
    const createStandard = async () => {
      const headers = rememberHeaders(await dependencies.headers(prepared.account, accountId))
      const body = new FormData()
      body.set("sdp", offer)
      body.set("session", JSON.stringify({ ...session, type: "realtime", model }))
      return (dependencies.standardFetch ?? fetch)("https://api.openai.com/v1/realtime/calls", {
        method: "POST", headers, body, signal, redirect: "error", cache: "no-store",
      })
    }
    const output = (session.audio as { output?: { voice?: string } } | undefined)?.output
    const response = standard ? await createStandard() : await dependencies.fetch(prepared.account, CALL_URL, {
      method: "POST", signal, redirect: "error",
      headers: { "content-type": "application/json", accept: "application/sdp", "openai-alpha": "quicksilver=v2" },
      body: JSON.stringify({ sdp: offer, session: { model, instructions, audio: output ? { output } : undefined, delegation: { type: "client" }, initial_items: session.initial_items } }),
    }, undefined, undefined, accountId, rememberHeaders)
    if (!response.ok) {
      await observeRealtimeFailure(response, account, model)
      throw new CodexLiveError("Codex live call failed.", response.status >= 400 && response.status < 500 ? response.status : 502)
    }
    const location = response.headers.get("location") || ""
    let callId = ""
    try { callId = new URL(location, "https://chatgpt.com").pathname.split("/").pop() || "" } catch { /* invalid upstream location */ }
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(callId)) {
      await response.body?.cancel().catch(() => undefined)
      throw new CodexLiveError("Codex live call returned an invalid location.")
    }
    let socket: WebSocket | undefined
    let socketClosed = false
    let confirmed = false
    let pending: Promise<boolean> | undefined
    const closeSocket = () => {
      if (socketClosed) return
      socketClosed = true
      signal.removeEventListener("abort", closeSocket)
      if (!standard && socket?.readyState === WebSocket.OPEN) {
        try { socket.send(JSON.stringify({ type: "session.close" })) } catch { /* hangup remains available */ }
      }
      try { socket?.close() } catch { /* socket may already be closed */ }
    }
    const terminate = (): Promise<boolean> => {
      closeSocket()
      if (confirmed) return Promise.resolve(true)
      if (pending) return pending
      const timeout = AbortSignal.timeout(10_000)
      const terminationHeaders = async (forceRefresh = false) => {
        try { return rememberHeaders(await dependencies.headers(prepared.account, accountId, forceRefresh)) }
        catch (error) {
          if (error instanceof CodexAccountUnavailableError && pinnedHeaders) return pinnedHeaders
          throw error
        }
      }
      const attempt = async () => {
        let headers = await terminationHeaders()
        if (timeout.aborted) return false
        try { await dependencies.hangup(callId, headers) }
        catch (error) {
          if (timeout.aborted || !(error instanceof CodexLiveHangupError) || error.status !== 401) throw error
          headers = await terminationHeaders(true)
          if (timeout.aborted) return false
          await dependencies.hangup(callId, headers)
        }
        return true
      }
      // Bound credential refresh as well as the HTTP request; a timed-out attempt
      // remains uncertain and a later explicit call may retry it.
      const timedOut = new Promise<false>(resolve => timeout.addEventListener("abort", () => resolve(false), { once: true }))
      pending = Promise.race([attempt().catch(() => false), timedOut]).then(result => {
        if (result) confirmed = true
        pending = undefined
        return result
      })
      return pending
    }
    signal.addEventListener("abort", closeSocket, { once: true })
    if (signal.aborted) closeSocket()
    let sdp: string
    try {
      sdp = (await boundedBody(response, MAX_SDP_BYTES))?.toString() ?? ""
      if (signal.aborted) throw new CodexLiveError("Live call was cancelled.", 503)
      if (!sdp.trim() || Buffer.byteLength(sdp) > MAX_SDP_BYTES) throw new CodexLiveError("Codex live call returned invalid SDP.")
    } catch (error) {
      closeSocket()
      throw error instanceof CodexLiveError
        ? new CodexLiveError(error.message, error.status, terminate)
        : new CodexLiveError("Codex live call returned invalid SDP.", 502, terminate)
    }
    let claimed = false
    return { sdp, terminate, connect: async () => {
      if (claimed) throw new CodexLiveError("Live sideband has already been claimed.", 409)
      claimed = true
      if (signal.aborted || socketClosed) throw new CodexLiveError("Live call was cancelled.", 503)
      const headers = rememberHeaders(await dependencies.headers(prepared.account, accountId))
      if (signal.aborted || socketClosed) throw new CodexLiveError("Live call was cancelled.", 503)
      const ws = standard
        ? dependencies.socket(`${STANDARD_SIDEBAND_URL}${encodeURIComponent(callId)}`, { ...headers, originator: "Codex Desktop" })
        : dependencies.socket(`${SIDEBAND_URL}${callId}`, { ...headers, "openai-alpha": "quicksilver=v2" })
      socket = ws
      return await new Promise<WebSocket>((resolve, reject) => {
        let opened = false
        const abort = () => { if (!opened) reject(new CodexLiveError("Live call was cancelled.", 503)) }
        const cleanup = () => signal.removeEventListener("abort", abort)
        signal.addEventListener("abort", abort, { once: true })
        ws.addEventListener("open", () => { opened = true; resolve(ws) }, { once: true })
        ws.addEventListener("error", () => { if (!opened) { cleanup(); reject(standard ? new StandardRealtimeSidebandError() : new CodexLiveError("Codex live sideband failed.")) } }, { once: true })
        ws.addEventListener("close", () => { cleanup(); if (!opened) reject(standard ? new StandardRealtimeSidebandError() : new CodexLiveError("Codex live sideband closed.")) }, { once: true })
        if (signal.aborted) abort()
      })
    } }
  }
}

export const createCodexLiveCall = createCodexLiveAdapter()
