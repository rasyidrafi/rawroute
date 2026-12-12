import { jsonError } from "@rawroute/observability/contracts/http"

import type { ModelEditorSave } from "../../../../../contracts/model-editor"
import { saveModelConfigurations, saveModelEditor, saveReviewedModelConfigurations } from "../../../../model-configurations"
import { modelRatesAt, listModelPricingVersions, listActiveModelPriceSummaries, syncModelPricingGroups } from "../../../../model-pricing"
import { listModels, listProviderModels, listProviders } from "../../../../store"

export async function GET(request: Request) {
  try {
    const url = new URL(request.url)
    const providerId = url.searchParams.get("providerId")
    const modelId = url.searchParams.get("modelId")
    if (providerId !== null || modelId !== null) {
      if (!providerId || !modelId) return jsonError("Provider and model are required.", 400)
      const model = (await listProviderModels(providerId)).find(entry => entry.id === modelId)
      if (!model) return jsonError("Local model not found.", 404)
      const versions = await listModelPricingVersions(model.id)
      const currentVersion = versions.filter(version => Date.parse(version.effectiveAt) <= Date.now()).sort((a, b) => b.effectiveAt.localeCompare(a.effectiveAt) || b.version - a.version)[0] || null
      return Response.json({ model, versions, currentVersion: modelRatesAt(currentVersion ?? undefined) ?? null })
    }
    const [providers, models, groups] = await Promise.all([listProviders(), listModels(), syncModelPricingGroups()])
    const prices = await listActiveModelPriceSummaries(models.map(model => model.id))
    return Response.json({ providers, models, groups, prices })
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Unable to load models.", 500)
  }
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null) as ModelEditorSave | null
  try {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Model configuration is required.")
    const keys = Object.keys(body)
    if ("reviewedTargets" in body) {
      if (keys.some(key => key !== "reviewedTargets")) throw new Error("Unexpected model editor field.")
      return Response.json({ models: await saveReviewedModelConfigurations(body.reviewedTargets) })
    }
    if ("targets" in body) {
      if (keys.some(key => !["targets", "patch"].includes(key))) throw new Error("Unexpected model editor field.")
      return Response.json({ models: await saveModelConfigurations(body.targets, body.patch) })
    }
    if (keys.some(key => !["providerId", "modelId", "identity", "patch", "repriceFromVersion"].includes(key))) throw new Error("Unexpected model editor field.")
    return Response.json({ model: await saveModelEditor(body.providerId, body.modelId, body.identity, body.patch, body.repriceFromVersion) })
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Unable to save model.", 400)
  }
}
