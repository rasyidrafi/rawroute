import { jsonError } from "@rawroute/observability/contracts/http"

import { invalidateKeyUsageDetail } from "../../../../../analytics"
import { recordLog } from "../../../../../logging"
import { ApiKeyConflictError, deleteApiKey, publicGatewayKey, rotateApiKey, updateApiKeyName } from "../../../../../store"

export async function PATCH(request: Request, params: { apiKeyId: string }) {
  const body = await request.json().catch(() => null) as Record<string, unknown> | null
  const name = typeof body?.name === "string" ? body.name.trim() : ""
  if (!name) return jsonError("API key name is required.", 400)
  if (name.length > 80) return jsonError("API key name must be 80 characters or fewer.", 400)
  if (body?.key !== undefined && typeof body.key !== "string") return jsonError("Invalid API key value.", 400)
  const key = body?.key?.trim()
  const { apiKeyId } = params
  try {
    const apiKey = key ? await rotateApiKey(apiKeyId, key, name) : await updateApiKeyName(apiKeyId, name)
    invalidateKeyUsageDetail(apiKeyId)
    recordLog(key ? "admin.gateway.api.key.rotated" : "admin.gateway.api.key.renamed", { apiKeyId }, { level: "info" })
    return Response.json({ ok: true, apiKey: publicGatewayKey(apiKey) })
  } catch (error) {
    recordLog(key ? "admin.gateway.api.key.rotation.failed" : "admin.gateway.api.key.rename.failed", { apiKeyId, error: error instanceof Error ? error.message : "Unknown error" }, { level: "error" })
    return jsonError(error instanceof Error ? error.message : "Unable to update API key.", error instanceof ApiKeyConflictError ? 409 : 400)
  }
}

export async function DELETE(_request: Request, params: { apiKeyId: string }) {
  const { apiKeyId } = params
  try {
    await deleteApiKey(apiKeyId)
    invalidateKeyUsageDetail(apiKeyId)
    recordLog("admin.gateway.api.key.deleted", { apiKeyId }, { level: "info" })
    return Response.json({ ok: true })
  } catch (error) {
    recordLog("admin.gateway.api.key.delete.failed", { apiKeyId, error: error instanceof Error ? error.message : "Unknown error" }, { level: "error" })
    return jsonError(error instanceof Error ? error.message : "Unable to delete API key.", 400)
  }
}
