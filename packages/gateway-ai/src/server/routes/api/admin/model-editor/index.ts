import { jsonError } from "@rawroute/observability/contracts/http"

import type { ModelEditorSave } from "../../../../../contracts/model-editor"
import { saveModelEditor } from "../../../../model-configurations"
import { modelRatesAt, listModelPricingVersions } from "../../../../model-pricing"
import { listProviderModels } from "../../../../store"

export async function GET(request: Request) {
  try {
    const url = new URL(request.url)
    const providerId = url.searchParams.get("providerId")
    const modelId = url.searchParams.get("modelId")
    if (!providerId || !modelId) return jsonError("Provider and model are required.", 400)
    const model = (await listProviderModels(providerId)).find(entry => entry.id === modelId)
    if (!model) return jsonError("Local model not found.", 404)
    const versions = await listModelPricingVersions(model.id)
    const currentVersion = versions.filter(version => Date.parse(version.effectiveAt) <= Date.now()).sort((a, b) => b.effectiveAt.localeCompare(a.effectiveAt) || b.version - a.version)[0] || null
    return Response.json({ model, versions, currentVersion: modelRatesAt(currentVersion ?? undefined) ?? null })
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Unable to load models.", 500)
  }
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null) as ModelEditorSave | null
  try {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Model configuration is required.")
    const keys = Object.keys(body)
    if (keys.some(key => !["providerId", "modelId", "identity", "patch", "repriceFromVersion"].includes(key))) throw new Error("Unexpected model editor field.")
    return Response.json({ model: await saveModelEditor(body.providerId, body.modelId, body.identity, body.patch, body.repriceFromVersion) })
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Unable to save model.", 400)
  }
}
