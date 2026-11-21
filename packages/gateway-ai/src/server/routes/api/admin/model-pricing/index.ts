import { findModelsDevCanonicalModel, searchModelsDevCanonicalModels } from "../../../../models-dev"
import { createPricingGroup, deletePricingGroup, getPricingAdminData, syncModelPricingGroups, updatePricingGroup } from "../../../../model-pricing"
import { jsonError } from "@rawroute/observability/contracts/http"

import { recordLog } from "../../../../logging"

export async function GET(request: Request) {
  try {
    const url = new URL(request.url)
    const query = url.searchParams.get("q")?.trim() || ""
    const modelId = url.searchParams.get("modelId")?.trim() || ""
    if (url.searchParams.get("catalog") === "models.dev" || query || modelId) {
      if (modelId) {
        const model = await findModelsDevCanonicalModel(modelId)
        return Response.json({ models: model ? [model] : [] })
      }
      return Response.json({ models: await searchModelsDevCanonicalModels(query, Number(url.searchParams.get("limit") || 50)) })
    }
    return Response.json(await getPricingAdminData())
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Unable to load model pricing.", 500)
  }
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null) as Record<string, unknown> | null
  const action = typeof body?.action === "string" ? body.action : ""
  try {
    const allowed = new Set(action === "sync" ? ["action"] : action === "create-group" ? ["action", "name", "modelIds"] : action === "update-group" ? ["action", "groupId", "name", "modelIds"] : action === "delete-group" ? ["action", "groupId"] : [])
    if (!body || Object.keys(body).some(key => !allowed.has(key))) throw new Error("Unsupported model group field.")
    if (action === "sync") {
      const groups = await syncModelPricingGroups()
      recordLog("admin.model.pricing.groups.synced", { count: groups.length }, { level: "info" })
      return Response.json({ groups })
    }
    if (action === "create-group") {
      const group = await createPricingGroup(String(body?.name || ""), Array.isArray(body?.modelIds) ? body.modelIds.filter((value): value is string => typeof value === "string") : [])
      recordLog("admin.model.pricing.group.created", { groupId: group.id }, { level: "info" })
      return Response.json({ group })
    }
    if (action === "update-group") {
      const group = await updatePricingGroup(String(body?.groupId || ""), Array.isArray(body?.modelIds) ? body.modelIds.filter((value): value is string => typeof value === "string") : [], undefined, typeof body?.name === "string" ? body.name : undefined)
      recordLog("admin.model.pricing.group.updated", { groupId: group.id }, { level: "info" })
      return Response.json({ group })
    }
    if (action === "delete-group") {
      const groupId = String(body?.groupId || "")
      await deletePricingGroup(groupId)
      recordLog("admin.model.pricing.group.deleted", { groupId }, { level: "info" })
      return Response.json({ ok: true })
    }

  } catch (error) {
    recordLog("admin.model.pricing.update.failed", { action, error: error instanceof Error ? error.message : "Unknown error" }, { level: "error" })
    return jsonError(error instanceof Error ? error.message : "Unable to update model pricing.", 400)
  }
  return jsonError("Unsupported model pricing action.", 400)
}
