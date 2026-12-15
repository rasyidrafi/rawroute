export async function GET() {
  return Response.json({
    service: "rawroute",
    endpoints: {
      realtimeCalls: "POST /v1/realtime/calls",
      realtimeSideband: "WS /v1/realtime?call_id=...",
      models: "GET /v1/models",
      chatCompletions: "POST /v1/chat/completions",
      responses: "POST /v1/responses",
      messages: "POST /v1/messages",
    },
  })
}
