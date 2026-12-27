import { jsonError } from "@rawroute/observability/contracts/http"
import { endpointKeys, setOpenMode } from "../../../../store"

export async function GET() {
  return Response.json({ endpoint: "/v1", ...await endpointKeys() })
}

export async function PATCH(request: Request) {
  const body = await request.json().catch(() => null) as { openMode?: unknown } | null
  if (typeof body?.openMode !== "boolean") return jsonError("Specify whether to enable Dangerously Open Mode.", 400)
  if (!await setOpenMode(body.openMode)) return jsonError("Dangerously Open Mode is unavailable in this workspace.", 409)
  return Response.json({ ok: true })
}
