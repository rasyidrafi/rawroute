import { realtimeCatalog } from "../codex/realtime-access"
import { liveModel, liveTranscriptionModel, realtimeModels } from "../../contracts/catalog"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { listModels, listProviders, listProviderApiKeys } from "../store"
import { createRealtimeCall, hangupRealtimeCall } from "./realtime"
import { authenticateRealtime, issueRealtimeSecret } from "./realtime-auth"

const realtimeIds = new Set<string>([...realtimeModels, liveTranscriptionModel])

async function capabilities(request: Request) {
  const principal = await authenticateRealtime(request)
  if (!principal) return Response.json({ error: { message: "Invalid gateway API key." } }, { status: 401 })
  return runInWorkspace(principal.auth.workspace, async () => {
    const [providers, models] = await Promise.all([listProviders(), listModels()])
    const provider = providers.find(p => p.prefix === "codex")
    const rows = provider ? realtimeCatalog(provider, models, await listProviderApiKeys(provider.id)) : []
    const data = rows.filter(({ model, status }) => realtimeIds.has(model) && status !== "unavailable" &&
      (!principal.session || principal.session.model === model || principal.session.model === "codex/" + model)).map(({ model, id, status }) => {
      if (model === liveTranscriptionModel) return { id, status, transports: ["websocket"], formats: ["openai"], intent: "transcription", events: "websocket" }
      if (model === liveModel) return { id, status, transports: ["webrtc"], formats: ["openai"], events: "sideband", tools: ["delegate_task"], voice: "account", voice_catalog: "/v1/audio/voices", voice_override: "best_effort", controls: ["conversation.item.create", "response.create"], turn_control: "server" }
      if (model === "skydive") return { id, status, transports: ["webrtc"], formats: ["skydive"], client_formats: ["canonical", "openai"], events: "data_channel", data_channel: 0, video: "H264", hangup: "cooperative", experimental: true }
      return { id, status, events: "websocket_or_data_channel", sideband: true, sideband_requires: "offer_without_data_channel", transports: ["websocket", "webrtc"], formats: ["openai"], voice: "session.update", tools: "upstream" }
    })
    return Response.json({ object: "list", data, requires_unlimited_key: false, entitlement: "upstream" }, { headers: { "cache-control": "no-store" } })
  })
}

export async function realtimeHttp(request: Request, path: string) {
  if (path === "/v1/realtime/client_secrets") return issueRealtimeSecret(request)
  const hangup = /^\/v1\/realtime\/calls\/([\w-]+)\/hangup$/.exec(path)
  const discover = path === "/v1/realtime/capabilities"
  if (!discover && !hangup && path !== "/v1/realtime/calls") return new Response(null, { status: 404 })
  const cors = {
    "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Expose-Headers": "Location",
  }
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors })
  if (request.method !== (discover ? "GET" : "POST")) return new Response(null, { status: 405 })
  const response = await (discover ? capabilities(request) : hangup ? hangupRealtimeCall(request, hangup[1]!) : createRealtimeCall(request))
  for (const [key, value] of Object.entries(cors)) response.headers.set(key, value)
  return response
}
