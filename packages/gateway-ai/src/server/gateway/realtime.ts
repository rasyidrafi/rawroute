import { authenticateProxyKey } from "../auth"
import { BudgetDeniedError, BudgetModelExcludedError, BudgetPricingUnavailableError, getBudgetRequestState } from "../analytics"
import { CodexLiveError, createCodexLiveCall } from "../codex/realtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { runWorkspaceActivity, runWithoutWorkspaceActivity } from "@rawroute/platform/server/workspace-activity"
import { admitGatewayExecution, gatewayDrainSignal } from "./admission"
import { resolveRealtimeModel } from "./model-resolution"
import { createRealtimeSessions } from "./realtime-sessions"
import { parseRealtimeInput } from "./realtime-input"

const SESSION_TTL_MS = 60_000
const encoder = new TextEncoder()
type LiveConnection = { connect: () => Promise<WebSocket>; close: () => void; signal: AbortSignal }
type Entry = LiveConnection & { timer?: ReturnType<typeof setTimeout>; cleanup: () => Promise<boolean> }
const calls = createRealtimeSessions<Entry>()
let createLiveCall = createCodexLiveCall
export function setRealtimeCreateCallForTests(override?: typeof createCodexLiveCall) { createLiveCall = override || createCodexLiveCall }
const failure = (status: number, message: string) => Response.json({ error: { message } }, { status })

export function listRealtimeCalls(workspaceId: string) { return calls.list(workspaceId) }
export function stopRealtimeCall(workspaceId: string, id: string) { return calls.stop(workspaceId, id) }

export async function cleanupRealtimeCalls(workspaceId: string) {
  const results = await Promise.all(calls.values(workspaceId).map(entry => entry.cleanup()))
  if (results.some(result => !result)) throw new Error("Unable to terminate a realtime call during workspace cleanup.")
}

export async function createRealtimeCall(request: Request): Promise<Response> {
  const auth = await authenticateProxyKey(request)
  if (!auth) return failure(401, "Invalid gateway API key.")
  return runWorkspaceActivity(auth.workspace.id, () => runInWorkspace(auth.workspace, async () => {
    let form: FormData
    try { form = await request.formData() } catch { return failure(400, "Expected multipart SDP and session.") }
    const parsed = parseRealtimeInput(form)
    if (!parsed) return failure(400, "Invalid SDP or realtime session.")
    const { sdp, session: input, instructions } = parsed
    let release: () => void
    try { release = admitGatewayExecution() } catch { return failure(503, "Gateway is draining requests for maintenance.") }
    const controller = new AbortController()
    let retained = false
    let onDrain: (() => void) | undefined
    const drainSignal = gatewayDrainSignal()
    try {
      const resolved = await resolveRealtimeModel()
      if (!resolved.upstream?.codex || !resolved.providerId || resolved.shared) return failure(503, "Realtime model is unavailable.")
      // Live audio usage is not currently reported to the budget ledger. Fail closed
      // for limited keys until the session can be metered and settled correctly.
      const state = await getBudgetRequestState(auth.apiKey.id, resolved.pricingGatewayModelId, resolved.providerModelId, input, encoder.encode(JSON.stringify(input)).length, "openai-responses")
      if (state.admission) return failure(403, "Realtime calls are unavailable for budget-limited keys.")
      const owner = auth.workspace
      const candidates = resolved.upstream.apiKeys.filter(key => key.enabled && key.credentialKind === "codex-oauth" && key.accountId)
      if (!candidates.length) return failure(503, "No enabled Codex accounts are available.")
      const id = crypto.randomUUID()
      let pending = true
      let closed = false
      let live: Awaited<ReturnType<typeof createCodexLiveCall>> | undefined
      let stopping: Promise<void> | undefined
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
      const entry: Entry = { signal: controller.signal, connect: () => {
        if (!live || controller.signal.aborted) throw new Error("Realtime call is closed.")
        return runWithoutWorkspaceActivity(() => runWorkspaceActivity(owner.id, () => runInWorkspace(owner, live!.connect)))
      }, close: () => close(), cleanup: async () => {
        if (stopping) await stopping
        if (closed) return true
        close(true)
        if (stopping) await stopping
        return closed
      } }
      const account = calls.selectAccount(auth.workspace.id, candidates)
      if (!account || !calls.reserve(id, JSON.stringify([auth.workspace.id, auth.apiKey.id]), auth.workspace.id, account.accountId!, {
        id, accountName: account.name, apiKeyName: auth.apiKey.name, apiKeyId: auth.apiKey.id, startedAt: Date.now(), status: "connecting",
      }, entry)) return failure(409, "All Codex accounts are busy with realtime calls.")
      retained = true
      onDrain = () => close()
      drainSignal.addEventListener("abort", onDrain, { once: true })
      if (drainSignal.aborted) close()
      const onRequestAbort = () => close()
      request.signal.addEventListener("abort", onRequestAbort, { once: true })
      if (request.signal.aborted) close()
      try { live = await runInWorkspace(owner, () => createLiveCall(account, sdp, instructions, controller.signal)) }
      catch (error) {
        if (error instanceof CodexLiveError && error.terminate) {
          live = { sdp: "", terminate: error.terminate, connect: async () => { throw error } }
          controller.abort()
        }
        throw error
      } finally { request.signal.removeEventListener("abort", onRequestAbort); pending = false; if (!live) finish(); else if (controller.signal.aborted) close() }
      if (controller.signal.aborted || request.signal.aborted) { close(); return failure(503, "Realtime call was interrupted.") }
      calls.setStatus(id, "active")
      entry.timer = setTimeout(() => close(), SESSION_TTL_MS)
      entry.timer.unref()
      return new Response(live.sdp, { status: 201, headers: { "content-type": "application/sdp", location: `/v1/realtime/calls/${id}`, "cache-control": "no-store" } })
    } catch (error) {
      if (error instanceof BudgetDeniedError) return failure(error.status, error.message)
      if (error instanceof BudgetModelExcludedError || error instanceof BudgetPricingUnavailableError) return failure(error.status, error.message)
      return failure(503, "Realtime call is unavailable.")
    } finally { if (!retained) { if (onDrain) drainSignal.removeEventListener("abort", onDrain); controller.abort(); release() } }
  }))
}

export async function claimRealtimeCall(request: Request): Promise<Response | LiveConnection> {
  const auth = await authenticateProxyKey(request)
  if (!auth) return failure(401, "Invalid gateway API key.")
  const id = new URL(request.url).searchParams.get("call_id")
  const entry = id ? calls.claim(id, JSON.stringify([auth.workspace.id, auth.apiKey.id])) : undefined
  if (!entry) return failure(404, "Realtime call not found.")
  clearTimeout(entry.timer)
  return { connect: entry.connect, close: entry.close, signal: entry.signal }
}
