import { linkedServerStatus } from "../../../../sync/admin-status"
import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { getWorkspace } from "@rawroute/platform/server/runtime"

export async function GET() {
  const id = currentWorkspaceId()
  const [workspace, status] = await Promise.all([getWorkspace(id), linkedServerStatus(id)])
  return Response.json({ ...status, workspaceName: workspace?.name }, { headers: { "cache-control": "no-store" } })
}
