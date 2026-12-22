import { afterEach, expect } from "bun:test"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { resolveGatewayModel } from "../../packages/gateway-ai/src/server/gateway/model-resolution"
import { upsertAlias, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import { testsInWorkspace } from "../helpers/workspace-test"

const test = testsInWorkspace("model-resolution")
const originalPath = process.env.SQLITE_PATH
const originalBackend = process.env.STORAGE_BACKEND

afterEach(async () => {
  await closeLocalDatabase()
  if (originalPath === undefined) delete process.env.SQLITE_PATH
  else process.env.SQLITE_PATH = originalPath
  if (originalBackend === undefined) delete process.env.STORAGE_BACKEND
  else process.env.STORAGE_BACKEND = originalBackend
})

test("exact and alias matches survive ambiguous shorthand and follow catalog changes", async () => {
  process.env.STORAGE_BACKEND = "sqlite"
  process.env.SQLITE_PATH = ":memory:"
  const provider = await upsertProvider({ name: "Owner", prefix: "owner", baseUrl: "https://example.com", protocol: "openai-chat", authType: "bearer" })
  const a = await upsertModel(provider.id, { name: "A", gatewayModelId: "owner/a", upstreamModel: "a" })
  expect((await resolveGatewayModel("a")).providerModelId).toBe(a.id)
  const b = await upsertModel(provider.id, { name: "B", gatewayModelId: "owner/b", upstreamModel: "a" })
  await expect(resolveGatewayModel("a")).rejects.toMatchObject({ code: "model_not_found" })
  expect((await resolveGatewayModel(a.gatewayModelId)).providerModelId).toBe(a.id)
  await upsertAlias({ alias: "chosen", name: "Chosen", targetModelId: b.id })
  expect(await resolveGatewayModel("chosen")).toMatchObject({ aliasName: "Chosen", providerModelId: b.id })
  await upsertModel(provider.id, { ...b, originalId: b.id, enabled: false })
  await expect(resolveGatewayModel("chosen")).rejects.toMatchObject({ code: "model_not_found" })
  expect((await resolveGatewayModel("a")).providerModelId).toBe(a.id)
  await upsertProvider({ ...provider, originalId: provider.id, enabled: false })
  await expect(resolveGatewayModel(a.id)).rejects.toMatchObject({ code: "model_not_found" })
})
