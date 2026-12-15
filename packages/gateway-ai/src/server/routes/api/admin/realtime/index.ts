import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { listRealtimeCalls } from "../../../../gateway/realtime"

export function GET() {
  return Response.json({ calls: listRealtimeCalls(currentWorkspaceId()), now: Date.now() }, { headers: { "cache-control": "no-store" } })
}
