export function callingEndpoints(service: "live" | "realtime" | "skydive" | "dictation" | "speech", model: string) {
  const path = service === "dictation" ? "/audio/transcriptions" : service === "speech" ? "/audio/speech" : "/realtime/calls"
  const endpoints = [{ method: "POST", path }]
  if (path === "/realtime/calls") endpoints.push(
    { method: "POST", path: "/realtime/client_secrets" },
    { method: "POST", path: "/realtime/calls/{call_id}/hangup" },
    { method: "WS", path: `/realtime?call_id={call_id}${service === "live" ? "&format=openai" : ""}` },
    { method: "GET", path: "/realtime/capabilities" },
  )
  if (service === "dictation") endpoints.push({ method: "WS", path: "/realtime?intent=transcription" })
  if (service === "realtime") endpoints.push({ method: "WS", path: `/realtime?model=${encodeURIComponent(model)}` })
  if (service === "live") endpoints.push({ method: "GET", path: "/audio/voices?language=en-US" })
  endpoints.push({ method: "GET", path: "/models" })
  return endpoints
}
