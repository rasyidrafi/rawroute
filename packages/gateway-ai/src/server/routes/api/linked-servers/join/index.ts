import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { joinServer } from "../../../../sync/pairing"
import { linkedServerError, readSmallJson } from "../shared"
import { jsonError } from "@rawroute/observability/contracts/http"

export async function POST(request: Request) {
  let body: Record<string, unknown> | null
  try {
    body = await readSmallJson(request)
  } catch (error) {
    return linkedServerError(error, "Unable to link this server.")
  }
  if (typeof body?.url !== "string" || !body.url.trim() || body.url.length > 4096) return jsonError("Paste a valid pairing link.", 400)

  try {
    await joinServer(currentWorkspaceId(), body.url)
    return Response.json({ ok: true })
  } catch (error) {
    return linkedServerError(error, "Unable to link this server.")
  }
}
