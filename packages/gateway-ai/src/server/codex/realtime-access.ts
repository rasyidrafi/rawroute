import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { liveModel, liveTranscriptionModel, liveProvider, builtInCodexModels } from "../../contracts/catalog"
import type { Model, Provider, ProviderApiKey } from "../../contracts/domain"
import { boundedBody } from "../realtime-body"

// Responses discovery omits realtime models. Only learn from the user's own calls.
const observations = new Map<string, { supported: boolean; until: number }>()
function key(account: ProviderApiKey, model: string) {
  return JSON.stringify([currentWorkspaceId(), account.id, account.accountId, model])
}
function supported(account: ProviderApiKey, model: string) {
  const item = observations.get(key(account, model))
  if (item && item.until > Date.now()) return item.supported
}
export function observeRealtime(account: ProviderApiKey, model: string, accepted: boolean) {
  record(key(account, model), accepted)
}
function record(id: string, accepted: boolean) {
  observations.delete(id)
  if (observations.size >= 4096) observations.delete(observations.keys().next().value!)
  observations.set(id, { supported: accepted, until: Date.now() + 15 * 60_000 })
}

function denied(code: unknown) {
  return typeof code === "string" && ["model_not_found", "model_not_supported", "model_access_denied", "unsupported_model", "feature_not_entitled"].includes(code)
}

export function watchRealtimeHandshake(socket: WebSocket, account: ProviderApiKey, model: string) {
  const id = key(account, model)
  socket.addEventListener("message", ({ data }) => {
    if (typeof data !== "string" || data.length > 65536) return
    try {
      const event = JSON.parse(data)
      if (event.type === "session.created") record(id, true)
      else if (event.type === "error" && denied(event.error?.code)) record(id, false)
    } catch { /* Unknown handshake. */ }
  }, { once: true })
}

export async function observeRealtimeFailure(response: Response, account: ProviderApiKey, model: string) {
  if (![400, 403, 404].includes(response.status)) {
    await response.body?.cancel().catch(() => undefined)
    return
  }
  try {
    const body = JSON.parse((await boundedBody(response, 16384))?.toString() ?? "null")
    const code = body?.error?.code ?? body?.detail?.code ?? body?.code
    if (denied(code)) observeRealtime(account, model, false)
  } catch { /* A generic refusal, malformed SDP or transient failure says nothing about entitlement. */ }
}

export function realtimeCandidates(accounts: ProviderApiKey[], model: string) {
  return accounts.filter(a => a.enabled && a.credentialKind === "codex-oauth" && a.accountId && supported(a, model) !== false)
}

export function realtimeCatalog(provider: Provider, models: Model[], accounts: ProviderApiKey[]) {
  return builtInCodexModels.map(model => {
    const kind = model === "codex-speech" ? "speech" : model === "codex-transcribe" || model === liveTranscriptionModel ? "transcription" : model === liveModel ? "live" : model === "skydive" ? "screen" : "realtime"
    const name = model === liveTranscriptionModel ? "Live transcription" : kind === "speech" ? "Codex Speech" : kind === "transcription" ? "Codex Dictation" : kind === "live" ? "GPT Live 1.1 Codex" : kind === "screen" ? "Skydive (experimental)" : model.replace("gpt-realtime", "GPT Realtime").replaceAll("-", " ").replace("mini", "Mini")
    const candidates = realtimeCandidates(accounts, model)
    const reason = !provider.enabled ? "Codex is disabled."
      : !accounts.some(a => a.enabled && a.credentialKind === "codex-oauth" && a.accountId) ? "Enable a Codex account."
      : !liveProvider([provider], models, model) ? "Model disabled or unavailable."
      : !candidates.length ? "All enabled accounts denied access. Retries resume within 15 minutes." : ""
    const verified = candidates.some(a => supported(a, model) === true)
    const status = reason ? "unavailable" : verified ? "verified" : "unverified"
    return { id: "codex/" + model, model, name, kind, status, reason: reason || (verified ? "An account accepted a recent request." : "Access checked on use.") }
  })
}
