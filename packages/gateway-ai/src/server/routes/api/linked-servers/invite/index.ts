import { createInvite } from "../../../../sync/pairing"
import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { linkedServerError } from "../shared"

export async function POST() {
  try {
    return Response.json(await createInvite(currentWorkspaceId()))
  } catch (error) {
    return linkedServerError(error, "Unable to create a pairing link.")
  }
}
