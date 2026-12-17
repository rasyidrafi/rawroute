import { findModelsDevCanonicalModel, searchModelsDevCanonicalModels } from "../../../../models-dev"
import { jsonError } from "@rawroute/observability/contracts/http"

export async function GET(request: Request) {
  try {
    const url = new URL(request.url)
    const query = url.searchParams.get("q")?.trim() || ""
    const modelId = url.searchParams.get("modelId")?.trim() || ""
    if (modelId) {
      const model = await findModelsDevCanonicalModel(modelId)
      return Response.json({ models: model ? [model] : [] })
    }
    return Response.json({ models: await searchModelsDevCanonicalModels(query, Number(url.searchParams.get("limit") || 50)) })
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Unable to load model pricing.", 500)
  }
}
