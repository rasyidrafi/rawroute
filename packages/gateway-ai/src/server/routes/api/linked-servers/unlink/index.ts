import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { unlinkServer } from "../../../../sync/pairing"
import { linkedServerError } from "../shared"

export async function POST() {
  try {
    await unlinkServer(currentWorkspaceId())
    return Response.json({ ok: true })
  } catch (error) {
    return linkedServerError(error, "Unable to unlink this server.")
  }
}
