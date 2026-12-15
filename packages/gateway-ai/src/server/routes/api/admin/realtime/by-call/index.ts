import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { jsonError } from "@rawroute/observability/contracts/http"
import { stopRealtimeCall } from "../../../../../gateway/realtime"

export function DELETE(_request: Request, params: { callId: string }) {
  if (!stopRealtimeCall(currentWorkspaceId(), params.callId)) return jsonError("Realtime call not found.", 404)
  return Response.json({ ok: true })
}
