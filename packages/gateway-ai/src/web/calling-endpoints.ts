import { liveModel } from "../contracts/catalog"

export function callingEndpoints(service: "realtime" | "skydive" | "dictation" | "speech", model: string) {
  const path = service === "dictation" ? "/audio/transcriptions" : service === "speech" ? "/audio/speech" : "/realtime/calls"
  const endpoints = [{ method: "POST", path }]
  if (service === "skydive") endpoints.push({ method: "POST", path: "/realtime/client_secrets" })
  if (path === "/realtime/calls") endpoints.push(
    { method: "POST", path: "/realtime/calls/{call_id}/hangup" },
    { method: "WS", path: "/realtime?call_id={call_id}" },
    { method: "GET", path: "/realtime/capabilities" },
  )
  if (service === "dictation") endpoints.push({ method: "WS", path: "/realtime?intent=transcription" })
  const live = service === "realtime" && model.replace(/^codex\//, "") === liveModel
  if (service === "realtime" && !live) endpoints.push({ method: "WS", path: `/realtime?model=${encodeURIComponent(model)}` })
  if (live) endpoints.push({ method: "GET", path: "/audio/voices?language=en-US" })
  endpoints.push({ method: "GET", path: "/models" })
  return endpoints
}
