export async function GET() {
  return Response.json({
    service: "rawroute",
    endpoints: {
      voices: "GET /v1/audio/voices",
      speech: "POST /v1/audio/speech",
      imageGenerations: "POST /v1/images/generations",
      transcriptions: "POST /v1/audio/transcriptions",
      liveTranscription: "WS /v1/realtime?intent=transcription",
      realtimeCalls: "POST /v1/realtime/calls",
      realtimeCapabilities: "GET /v1/realtime/capabilities",
      realtimeSecrets: "POST /v1/realtime/client_secrets",
      realtimeHangup: "POST /v1/realtime/calls/{call_id}/hangup",
      realtimeWebSocket: "WS /v1/realtime?model=gpt-realtime",
      realtimeSideband: "WS /v1/realtime?call_id=...",
      models: "GET /v1/models",
      chatCompletions: "POST /v1/chat/completions",
      responses: "POST /v1/responses",
      messages: "POST /v1/messages",
    },
  })
}
