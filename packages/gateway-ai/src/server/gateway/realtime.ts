import { observeRealtime, realtimeCandidates, watchRealtimeHandshake } from "../codex/realtime-access"
import { authenticateRealtime, type RealtimePrincipal } from "./realtime-auth"
import { createSkydiveCall, SkydiveError } from "../codex/skydive"
import { openStandardRealtime } from "../codex/standard-realtime"
import { isStandardRealtimeModel, liveModel, liveTranscriptionModel } from "../../contracts/catalog"
import type { ProviderApiKey } from "../../contracts/domain"
import { assertUnlimitedModelsAllowed, BudgetModelExcludedError } from "../analytics"
import { CodexLiveError, createCodexLiveCall, StandardRealtimeSidebandError } from "../codex/realtime"
import { recordLog } from "../logging"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { runWorkspaceActivity, runWithoutWorkspaceActivity } from "@rawroute/platform/server/workspace-activity"
import { admitGatewayExecution, gatewayDrainSignal } from "./admission"
import { resolveRealtimeModel } from "./model-resolution"
import { createRealtimeSessions } from "./realtime-sessions"
import { LiveToolsError, liveToolsFailure, offersDataChannel, readRealtimeInput, type RealtimeSession } from "./realtime-input"

const SESSION_TTL_MS = 60_000
// A normal WebRTC client uses its data channel without claiming a sideband.
const WEBRTC_SESSION_TTL_MS = 60 * 60_000
type TranscriptionSession = Record<string, unknown> & { type: "transcription"; model: typeof liveTranscriptionModel; instructions?: never }
type Connect = () => Promise<WebSocket | undefined>
type Transport = { sdp: string; connect: Connect; terminate: () => Promise<boolean> }
type LiveConnection = { transcription?: boolean; translate?: { model: string; sessionId: string; instructions: string }; initial?: Record<string, unknown>; connect: Connect; close: () => void; signal: AbortSignal }
type Entry = LiveConnection & { model: string; instructions: string; timer?: ReturnType<typeof setTimeout>; cleanup: () => Promise<boolean> }
const calls = createRealtimeSessions<Entry>()
let createLiveCall = createCodexLiveCall
let skydive = createSkydiveCall
let standard = openStandardRealtime
export function setAdditionalTransportsForTests(screen = createSkydiveCall, ws = openStandardRealtime) { skydive = screen; standard = ws }

async function prepareTransport(account: ProviderApiKey, input: RealtimeSession | TranscriptionSession, sdp: string, signal: AbortSignal): Promise<Transport> {
  const model = input.model.replace(/^codex\//, "")
  const instructions = input.instructions ?? ""
  if (model !== "skydive" && sdp) {
    const call = await createLiveCall(account, sdp, instructions, signal, input)
    if (isStandardRealtimeModel(model) && offersDataChannel(sdp)) {
      return { ...call, connect: async () => undefined }
    }
    return call
  }
  if (model === "skydive") {
    const options = { instructions, prompt: input.prompt, platform: input.platform, reasoning_effort: input.reasoning_effort, drawing: input.drawing }
    const answer = await skydive(account, sdp, options, signal)
    // The browser owns the data channel. Closing its control socket ends the local lease.
    return { sdp: answer.sdp, connect: async () => undefined, terminate: async () => true }
  }
  let socket: WebSocket | undefined
  return { sdp: "", connect: async () => {
    socket = await standard(account, model, signal, connecting => { socket = connecting })
    watchRealtimeHandshake(socket, account, model)
    return socket
  }, terminate: async () => {
    if (!socket || socket.readyState === WebSocket.CLOSED) return true
    const ws = socket
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(ws.readyState === WebSocket.CLOSED), 5000)
      ws.addEventListener("close", () => { clearTimeout(timer); resolve(true) }, { once: true })
      ws.close()
    })
  } }
}

export function setRealtimeCreateCallForTests(override?: typeof createCodexLiveCall) { createLiveCall = override || createCodexLiveCall }
const failure = (status: number, message: string) => Response.json({ error: { message } }, { status })

export function listRealtimeCalls(workspaceId: string) { return calls.list(workspaceId) }
export function stopRealtimeCall(workspaceId: string, id: string) { return calls.stop(workspaceId, id) }

export async function cleanupRealtimeCalls(workspaceId: string) {
  const results = await Promise.all(calls.values(workspaceId).map(entry => entry.cleanup()))
  if (results.some(result => !result)) throw new Error("Unable to terminate a realtime call during workspace cleanup.")
}

export async function createRealtimeCall(request: Request): Promise<Response> {
  const principal = await authenticateRealtime(request)
  if (!principal) return failure(401, "Invalid gateway API key.")
  const parsed = await readRealtimeInput(request, principal.session).catch((error: unknown) =>
    error instanceof LiveToolsError ? liveToolsFailure() : undefined)
  if (parsed instanceof Response) return parsed
  if (!parsed) return failure(400, "Invalid SDP or realtime session.")
  const result = await reserve(request, principal, parsed.session, parsed.sdp)
  if (result instanceof Response) return result
  return new Response(result.sdp, { status: 201, headers: { "content-type": "application/sdp", location: `/v1/realtime/calls/${result.id}`, "cache-control": "no-store" } })
}

async function reserve(request: Request, principal: RealtimePrincipal, input: RealtimeSession | TranscriptionSession, sdp: string) {
  const { auth } = principal
  const model = input.model.replace(/^codex\//, "")
  return runWorkspaceActivity(auth.workspace.id, () => runInWorkspace(auth.workspace, async () => {
    let release: () => void
    try { release = admitGatewayExecution() } catch { return failure(503, "Gateway is draining requests for maintenance.") }
    const controller = new AbortController()
    let retained = false
    let onDrain: (() => void) | undefined
    const drainSignal = gatewayDrainSignal()
    try {
      const resolved = await resolveRealtimeModel(model)
      if (!resolved.upstream?.codex || !resolved.providerId || resolved.shared) return failure(503, "Realtime model is unavailable.")
      // Realtime usage is not yet settled in the budget ledger, so spend limits
      // and pricing do not gate calls. Explicit Unlimited Mode exclusions still apply.
      await assertUnlimitedModelsAllowed([input.model, resolved.pricingGatewayModelId, resolved.providerModelId])
      const owner = auth.workspace
      const candidates = realtimeCandidates(resolved.upstream.apiKeys, model)
      if (!candidates.length) return failure(503, "No enabled Codex accounts are available.")
      // Only standard Realtime supports concurrent calls per account here.
      const locked = !isStandardRealtimeModel(model)
      const id = crypto.randomUUID()
      let pending = true
      let closed = false
      let live: Transport | undefined
      let stopping: Promise<void> | undefined
      let connecting: Promise<WebSocket | undefined> | undefined
      let admissionHeld = true
      const releaseAdmission = () => { if (admissionHeld) { admissionHeld = false; release() } }
      const finish = () => {
        if (closed) return
        closed = true
        clearTimeout(entry.timer)
        calls.delete(id)
        if (onDrain) drainSignal.removeEventListener("abort", onDrain)
        controller.abort()
        releaseAdmission()
      }
      const close = (cleanup = false) => {
        if (closed) return
        controller.abort()
        clearTimeout(entry.timer)
        if (pending || stopping) { calls.setStatus(id, "stopping"); return }
        if (!live) { finish(); return }
        if (!admissionHeld) {
          try { release = admitGatewayExecution(); admissionHeld = true }
          catch { return }
        }
        calls.setStatus(id, "stopping")
        stopping = Promise.resolve().then(async () => {
          // Credential refresh can still be using workspace storage before a
          // socket exists. Keep admission until that work has also settled.
          if (connecting) await connecting.catch(() => undefined)
          let terminated = false
          try {
            terminated = cleanup
              ? await runInWorkspace(owner, () => live!.terminate())
              : await runWithoutWorkspaceActivity(() => runWorkspaceActivity(owner.id, () => runInWorkspace(owner, () => live!.terminate())))
          } catch { /* closed workspace or failed hangup: keep the account blocked */ }
          stopping = undefined
          if (closed) return
          if (terminated) finish()
          else {
            calls.setStatus(id, "stop_failed")
            releaseAdmission()
          }
        })
      }
      const entry: Entry = { model, instructions: input.instructions ?? "", signal: controller.signal, connect: () => {
        if (!live || controller.signal.aborted) throw new Error("Realtime call is closed.")
        connecting ??= runWithoutWorkspaceActivity(() => runWorkspaceActivity(owner.id, () => runInWorkspace(owner, async () => {
          try { return await live!.connect() }
          catch (error) {
            if (error instanceof StandardRealtimeSidebandError) recordLog("gateway.realtime.sideband.failed", { apiKeyId: auth.apiKey.id, accountId: account?.id, model }, { level: "warn" })
            throw error
          }
        })))
        return connecting
      }, close: () => close(), cleanup: async () => {
        if (stopping) await stopping
        if (closed) return true
        close(true)
        if (stopping) await stopping
        return closed
      } }
      // Body streaming and policy resolution may outlive the issuing key.
      const current = await authenticateRealtime(request)
      if (current?.owner !== principal.owner) return failure(401, "Realtime credential revoked.")
      let account = locked ? calls.selectAccount(auth.workspace.id, candidates) : calls.pickAccount(auth.workspace.id, candidates)
      if (!account) return failure(409, "All Codex accounts are busy with realtime calls.")
      if (!principal.consume()) return failure(401, "Expired or consumed realtime secret.")
      const info = {
        id, model, accountName: account.name, apiKeyName: auth.apiKey.name, apiKeyId: auth.apiKey.id, startedAt: Date.now(), status: "connecting" as const,
      }
      const registered = locked
        ? calls.reserve(id, principal.owner, auth.workspace.id, account.accountId!, info, entry)
        : calls.track(id, principal.owner, auth.workspace.id, info, entry)
      if (!registered) return failure(409, "All Codex accounts are busy with realtime calls.")
      retained = true
      onDrain = () => close()
      drainSignal.addEventListener("abort", onDrain, { once: true })
      if (drainSignal.aborted) close()
      const onRequestAbort = () => close()
      request.signal.addEventListener("abort", onRequestAbort, { once: true })
      if (request.signal.aborted) close()
      const timeout = setTimeout(() => close(), 30_000)
      const attempted = new Set<string>()
      try {
        while (true) {
          attempted.add(account.accountId!)
          try {
            live = await runInWorkspace(owner, () => prepareTransport(account!, input, sdp, controller.signal))
            break
          } catch (error) {
            const rejected = (error instanceof CodexLiveError && !error.terminate || error instanceof SkydiveError) && [403, 404, 429].includes(error.status)
            if (!rejected || controller.signal.aborted) throw error
            const pool = candidates.filter(candidate => !attempted.has(candidate.accountId!))
            const next = locked ? calls.selectAccount(auth.workspace.id, pool) : calls.pickAccount(auth.workspace.id, pool)
            if (!next) throw error
            if (locked) { if (!calls.switchAccount(id, next.accountId!, next.name)) throw error }
            else calls.setAccountName(id, next.name)
            account = next
          }
        }
      }
      catch (error) {
        if (error instanceof CodexLiveError && error.terminate) {
          live = { sdp: "", terminate: error.terminate, connect: async () => { throw error } }
          controller.abort()
        }
        throw error
      } finally { clearTimeout(timeout); request.signal.removeEventListener("abort", onRequestAbort); pending = false; if (!live) finish(); else if (controller.signal.aborted) close() }
      if (controller.signal.aborted || request.signal.aborted) { close(); return failure(503, "Realtime call was interrupted.") }
      if (sdp) observeRealtime(account, model, true)
      calls.setStatus(id, "active")
      const ttl = isStandardRealtimeModel(model) && offersDataChannel(sdp) ? WEBRTC_SESSION_TTL_MS : SESSION_TTL_MS
      entry.timer = setTimeout(() => close(), ttl)
      entry.timer.unref()
      return { id, sdp: live.sdp }
    } catch (error) {
      if (error instanceof BudgetModelExcludedError) return failure(error.status, error.message)
      return failure(503, "Realtime call is unavailable.")
    } finally { if (!retained) { if (onDrain) drainSignal.removeEventListener("abort", onDrain); controller.abort(); release() } }
  }))
}

export async function claimRealtimeCall(request: Request): Promise<Response | LiveConnection> {
  const principal = await authenticateRealtime(request)
  if (!principal) return failure(401, "Invalid gateway API key.")
  const query = new URL(request.url).searchParams
  const format = query.get("format")
  let id = query.get("call_id")
  let initial: Record<string, unknown> | undefined
  if (query.has("intent")) {
    if (query.get("intent") !== "transcription" || query.getAll("intent").length !== 1 ||
      query.has("call_id") || query.has("model") || format !== null || (principal.session && principal.session.type !== "transcription")) {
      return failure(400, "Invalid transcription session.")
    }
    const result = await reserve(request, principal, { type: "transcription", model: liveTranscriptionModel }, "")
    if (result instanceof Response) return result
    id = result.id
    if (principal.session) {
      initial = { ...principal.session }
      delete initial.model
    }
  } else if (query.has("model")) {
    const model = query.get("model")!.replace(/^codex\//, "")
    const issued = principal.session?.model
    if (query.has("call_id") || (format !== null && format !== "openai") || !isStandardRealtimeModel(model) ||
      (issued !== undefined && (typeof issued !== "string" || issued.replace(/^codex\//, "") !== model))) return failure(400, "Invalid WebSocket model or session.")
    const config = { ...principal.session, type: "realtime" as const, model }
    if (Object.keys(config).length > 2) {
      initial = { ...config }
      delete initial.model
    }
    const result = await reserve(request, principal, config, "")
    if (result instanceof Response) return result
    id = result.id
  }
  const owned = id && calls.owned(id, principal.owner)
  if (!id || !owned) return failure(404, "Realtime call not found.")
  if (format !== null && (format !== "openai" || owned.model === "skydive")) return failure(400, "Unsupported event format.")
  const entry = calls.claim(id, principal.owner)
  if (!entry) return failure(404, "Realtime call not found.")
  clearTimeout(entry.timer)
  const translate = entry.model === liveModel ? { model: entry.model, sessionId: id, instructions: entry.instructions } : undefined
  return { connect: entry.connect, close: entry.close, signal: entry.signal, transcription: entry.model === liveTranscriptionModel, translate, initial }
}

export async function hangupRealtimeCall(request: Request, id: string) {
  const principal = await authenticateRealtime(request)
  if (!principal) return failure(401, "Invalid gateway API key.")
  const entry = calls.owned(id, principal.owner)
  if (!entry) return failure(404, "Realtime call not found.")
  entry.close()
  return new Response(null, { status: 202 })
}
