import { authenticateProxyKey } from "../../../../auth"
import { catalogLiteLlmModelInfo } from "../../../../../contracts/catalog"
import { jsonError } from "@rawroute/observability/contracts/http"

import { readCatalogData } from "../../../../store"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"

type Catalog = Awaited<ReturnType<typeof readCatalogData>>
// One read-only snapshot, weakly keyed so we never retain provider headers.
// Only the public model projection is serialized, never the catalog itself.
let cached = new WeakMap<Catalog, { body: Blob; expiresAt: number }>()
const headers = Response.json(null, { headers: { "cache-control": "private, no-store" } }).headers

export async function GET(request: Request) {
  const authenticated = await authenticateProxyKey(request)
  if (!authenticated) return jsonError("Invalid gateway API key.", 401)
  return runInWorkspace(authenticated.workspace, async () => {
    const data = await readCatalogData()
    const hit = cached.get(data)
    if (hit && hit.expiresAt > Date.now()) return new Response(hit.body, { headers })

    const body = new Blob([JSON.stringify({ data: catalogLiteLlmModelInfo(data.providers, data.models, data.aliases) })])
    cached = new WeakMap()
    if (body.size <= 512 * 1024) cached.set(data, { body, expiresAt: Date.now() + 60_000 })
    return new Response(body, { headers })
  })
}
