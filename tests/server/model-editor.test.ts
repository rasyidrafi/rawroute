import { afterEach, expect, test } from "bun:test"
import type { Server } from "bun"
import { apiRoutes } from "../../apps/console/src/server/routes"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { createSession, createWorkspace, identity, resetWorkspacesForTests, updateMeta } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { _resetMemoryBackend, deleteAlias, deleteCombo, upsertAlias, upsertCombo, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import { listSharedModelsForRecipient, resetModelSharesForTests, setModelShareTargets } from "../../packages/gateway-ai/src/server/model-shares"
import { listActiveModelPriceSummaries, saveModelPricingVersion } from "../../packages/gateway-ai/src/server/model-pricing"
import type { Model, ModelEditorDetail, ModelPriceSummary } from "../../packages/gateway-ai/src/contracts"

let server: Server<undefined> | undefined
const originalPath = process.env.SQLITE_PATH
afterEach(async () => {
  await server?.stop(true)
  server = undefined
  await closeLocalDatabase()
  process.env.STORAGE_BACKEND = "memory"
  if (originalPath === undefined) delete process.env.SQLITE_PATH
  else process.env.SQLITE_PATH = originalPath
})

for (const backend of ["memory", "sqlite"] as const) test(`${backend}: provider editor HTTP saves and reads only local models atomically`, async () => {
  process.env.STORAGE_BACKEND = backend
  if (backend === "sqlite") process.env.SQLITE_PATH = ":memory:"
  _resetMemoryBackend()
  resetModelSharesForTests()
  identity.reset()
  await identity.readMeta()
  await updateMeta(meta => { meta.admin.mustChangePassword = false })
  await resetWorkspacesForTests()
  const owner = await createWorkspace("Editor owner")
  const recipient = await createWorkspace("Editor recipient")
  const provider = await runInWorkspace(owner, () => upsertProvider({ name: "Owner", prefix: "owner", baseUrl: "https://example.test", protocol: "openai-chat", authType: "none" }))
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: apiRoutes })
  const base = server.url
  process.env.RAWROUTE_PUBLIC_URL = base.origin
  const cookie = (await createSession(new Request(base))).split(";", 1)[0]
  const call = (workspace: string | undefined, body?: unknown, query = "") => fetch(new URL(`/api/admin/model-editor${query}`, base), { method: body === undefined ? "GET" : "POST", headers: { cookie, origin: base.origin, "content-type": "application/json", ...(workspace ? { "x-rawroute-workspace-id": workspace } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const pricing = { rates: { inputMicrosPerMillion: 10, outputMicrosPerMillion: 20, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] }
  expect((await call(undefined)).status).toBe(400)
  expect((await call(owner.id, undefined, `?providerId=${provider.id}`)).status).toBe(400)

  const added = await call(owner.id, { providerId: provider.id, identity: { name: "First", gatewayModelId: "first", upstreamModel: "first" }, patch: { catalogReference: { id: "vendor/full-id", source: "models.dev" }, requestDefaults: { payload: { temperature: 0.3 } }, pricing } })
  expect(added.status).toBe(200)
  const first = (await added.json() as { model: Model }).model
  const tierResponse = await call(owner.id, { providerId: provider.id, identity: { name: "Tier model", gatewayModelId: "tier-model", upstreamModel: "tier-model" }, patch: {} })
  const tierModel = (await tierResponse.json() as { model: Model }).model
  for (const tier of ["inherit", "provider-default"]) {
    const configured = { ...pricing, serviceTiers: [{ serviceTier: tier, ...pricing.rates, contextTiers: [] }] }
    const saved = await call(owner.id, { providerId: provider.id, modelId: tierModel.id, identity: {}, patch: { pricing: configured, requestDefaults: { serviceTier: tier } } })
    expect(saved.status).toBe(200)
    expect((await saved.json() as { model: Model }).model.requestDefaults?.serviceTier).toBe(tier)
  }
  expect((await call(owner.id, { providerId: provider.id, modelId: tierModel.id, identity: {}, patch: { pricing, requestDefaults: { serviceTier: null } } })).status).toBe(200)
  await runInWorkspace(owner, async () => { const { deleteModel } = await import("../../packages/gateway-ai/src/server/store"); await deleteModel(provider.id, tierModel.id) })

  const secondRates = { inputMicrosPerMillion: 42, outputMicrosPerMillion: 20, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
  const secondResponse = await call(owner.id, { providerId: provider.id, identity: { name: "Second", gatewayModelId: "second", upstreamModel: "second" }, patch: { pricing: { rates: secondRates, contextTiers: [], serviceTiers: [] } } })
  expect(secondResponse.status).toBe(200)
  const second = (await secondResponse.json() as { model: Model }).model
  const singleResponse = await call(owner.id, { providerId: provider.id, identity: { name: "solo", gatewayModelId: "solo", upstreamModel: "solo" }, patch: { pricing } })
  const solo = (await singleResponse.json() as { model: Model }).model
  const detail = async (model: Model, workspace = owner.id) => call(workspace, undefined, `?providerId=${encodeURIComponent(provider.id)}&modelId=${encodeURIComponent(model.id)}`)
  const soloDetail = await (await detail(solo)).json() as ModelEditorDetail
  expect(soloDetail.currentVersion?.inputMicrosPerMillion).toBe(10)
  expect((await call(owner.id, { providerId: provider.id, modelId: solo.id, identity: { gatewayModelId: "solo-renamed" }, patch: {} })).status).toBe(200)
  const renamedSolo = await (await detail(solo)).json() as ModelEditorDetail
  expect(renamedSolo.model.gatewayModelId).toBe("owner/solo-renamed")
  expect(renamedSolo.versions).toHaveLength(1)
  expect((await runInWorkspace(owner, () => listActiveModelPriceSummaries([solo.id])))[solo.id]).toEqual({ inputMicrosPerMillion: 10, outputMicrosPerMillion: 20 })
  await runInWorkspace(owner, async () => { const { deleteModel } = await import("../../packages/gateway-ai/src/server/store"); await deleteModel(provider.id, solo.id) })
  expect((await detail(solo)).status).toBe(404)

  let read = await (await detail(first)).json() as ModelEditorDetail
  expect(read.model.catalogReference?.id).toBe("vendor/full-id")
  expect(read.currentVersion?.inputMicrosPerMillion).toBe(10)
  expect(read.versions).toHaveLength(1)

  const jobsCall = (workspace: string | undefined, body?: unknown, suffix = "") => fetch(new URL(`/api/admin/model-pricing/jobs${suffix}`, base), { method: body === undefined ? "GET" : "POST", headers: { cookie, origin: base.origin, "content-type": "application/json", ...(workspace ? { "x-rawroute-workspace-id": workspace } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  expect((await jobsCall(undefined)).status).toBe(400)
  expect((await jobsCall(recipient.id, { modelId: first.id, versionId: read.currentVersion!.id })).status).toBe(400)
  const queued = await jobsCall(owner.id, { modelId: first.id, versionId: read.currentVersion!.id })
  expect(queued.status).toBe(202)
  const queuedJob = (await queued.json() as { job: { id: string; totalEvents: number } }).job
  expect(queuedJob.totalEvents).toBe(0)
  const assertPublic = (value: unknown) => { const json = JSON.stringify(value); expect(json).not.toContain("frozenTargets"); expect(json).not.toContain("repricingCheckpoint"); expect(json).not.toContain("frozenVersions") }
  assertPublic(queuedJob)
  const byId = await jobsCall(owner.id, undefined, `/${queuedJob.id}`)
  expect(byId.status).toBe(200)
  assertPublic(await byId.json())
  const history = await (await jobsCall(owner.id)).json() as { jobs: { id: string }[] }
  expect(history.jobs.some(job => job.id === queuedJob.id)).toBe(true)
  assertPublic(history)

  const renamed = await call(owner.id, { providerId: provider.id, modelId: first.id, identity: { gatewayModelId: "renamed" }, patch: { catalogReference: null } })
  expect(renamed.status).toBe(200)
  read = await (await detail(first)).json() as ModelEditorDetail
  expect(read.model.gatewayModelId).toBe("owner/renamed")
  expect(read.model.catalogReference).toBeUndefined()
  expect(read.model.requestDefaults?.payload).toEqual({ temperature: 0.3 })
  expect(read.versions).toHaveLength(1)
  const bad = await call(owner.id, { providerId: provider.id, modelId: first.id, identity: { gatewayModelId: "failed" }, patch: { pricing: { ...pricing, rates: { ...pricing.rates, inputMicrosPerMillion: -1 } } } })
  expect(bad.status).toBe(400)
  expect((await (await detail(first)).json() as ModelEditorDetail).model.gatewayModelId).toBe("owner/renamed")
  expect((await call(owner.id, { providerId: provider.id, identity: { name: "Bad", gatewayModelId: "bad", upstreamModel: "bad" }, patch: { pricing: { ...pricing, rates: {} } } })).status).toBe(400)
  expect((await call(owner.id, { providerId: provider.id, modelId: first.id, identity: { gatewayModelId: "second" }, patch: {} })).status).toBe(400)
  expect((await call(owner.id, { providerId: provider.id, modelId: first.id, identity: {}, patch: { pricing: { ...pricing, rates: { ...pricing.rates, modelId: "bad" } } } })).status).toBe(400)
  expect((await call(owner.id, { targets: [{ providerId: provider.id, modelId: first.id }], patch: {} })).status).toBe(400)
  expect((await call(owner.id, { reviewedTargets: [], patch: {} })).status).toBe(400)

  expect((await call(owner.id, { providerId: provider.id, modelId: first.id, identity: {}, patch: { requestDefaults: { reasoning: { mode: "override", effort: "high" }, payload: { temperature: 0.5 } } } })).status).toBe(200)
  expect((await call(owner.id, { providerId: provider.id, modelId: first.id, identity: {}, patch: { requestDefaults: { payload: {} } } })).status).toBe(200)
  expect((await (await detail(first)).json() as ModelEditorDetail).model.requestDefaults).toEqual({ reasoning: { mode: "override", effort: "high" } })
  expect((await call(owner.id, { providerId: provider.id, modelId: first.id, identity: {}, patch: { requestDefaults: { reasoning: null } } })).status).toBe(200)
  expect((await (await detail(first)).json() as ModelEditorDetail).model.requestDefaults).toBeUndefined()

  expect((await call(owner.id, { providerId: provider.id, modelId: first.id, identity: {}, patch: { catalogReference: { source: "custom", id: "custom/group" }, pricing } })).status).toBe(200)
  const linked = await (await detail(first)).json() as ModelEditorDetail
  expect(linked.model.catalogReference?.id).toBe("custom/group")
  expect(linked.versions).toEqual(read.versions)
  expect((await call(owner.id, { providerId: provider.id, modelId: first.id, identity: {}, patch: { catalogReference: null } })).status).toBe(200)
  const unlinked = await (await detail(first)).json() as ModelEditorDetail
  expect(unlinked.model.catalogReference).toBeUndefined()
  expect(unlinked.versions).toEqual(read.versions)
  expect((await call(owner.id, { providerId: provider.id, modelId: first.id, identity: {}, patch: { catalogReference: { source: "custom", id: "custom/group" } } })).status).toBe(200)

  const alias = await runInWorkspace(owner, () => upsertAlias({ alias: "route-alias", name: "Route alias", targetModelId: "owner/renamed" }))
  const renameRequest = { providerId: provider.id, modelId: first.id, identity: { gatewayModelId: "blocked" }, patch: { catalogReference: null, pricing: { ...pricing, rates: { ...pricing.rates, inputMicrosPerMillion: 77 } } } }
  let blocked = await call(owner.id, renameRequest)
  expect(blocked.status).toBe(400)
  expect(await blocked.text()).toContain("aliases")
  expect((await (await detail(first)).json() as ModelEditorDetail).currentVersion?.inputMicrosPerMillion).toBe(10)
  expect((await (await detail(first)).json() as ModelEditorDetail).model.catalogReference?.id).toBe("custom/group")
  await runInWorkspace(owner, () => deleteAlias(alias.id))
  const combo = await runInWorkspace(owner, () => upsertCombo({ name: "Fallback", combo: "fallback", members: [{ modelId: "owner/renamed" }] }))
  blocked = await call(owner.id, renameRequest)
  expect(blocked.status).toBe(400)
  await runInWorkspace(owner, () => deleteCombo(combo.id))

  await runInWorkspace(owner, () => setModelShareTargets(first.id, [recipient.id]))
  const [shared] = await runInWorkspace(recipient, listSharedModelsForRecipient)
  expect(shared).toBeDefined()
  const recipientProvider = await runInWorkspace(recipient, () => upsertProvider({ name: "Recipient", prefix: "recipient", baseUrl: "https://example.test", protocol: "openai-chat", authType: "none" }))
  const recipientAdded = await call(recipient.id, { providerId: recipientProvider.id, identity: { name: "Local", gatewayModelId: "local", upstreamModel: "local" }, patch: {} })
  const recipientModel = (await recipientAdded.json() as { model: Model }).model
  const recipientDetail = await (await call(recipient.id, undefined, `?providerId=${encodeURIComponent(recipientProvider.id)}&modelId=${encodeURIComponent(recipientModel.id)}`)).json() as ModelEditorDetail
  expect(recipientDetail.currentVersion).toBeNull()
  blocked = await call(owner.id, renameRequest)
  expect(blocked.status).toBe(400)
  expect((await (await detail(first)).json() as ModelEditorDetail).model.gatewayModelId).toBe("owner/renamed")
  await runInWorkspace(owner, () => setModelShareTargets(first.id, []))
  expect((await call(owner.id, { providerId: provider.id, modelId: first.id, identity: { gatewayModelId: "independent" }, patch: {} })).status).toBe(200)
  expect((await detail(first, recipient.id)).status).toBe(404)
  expect((await call(recipient.id, { providerId: provider.id, modelId: shared!.id, identity: {}, patch: { catalogReference: null } })).status).toBe(400)
  expect((await call(recipient.id, { providerId: provider.id, modelId: first.id, identity: { name: "Foreign" }, patch: {} })).status).toBe(400)
  expect((await (await detail(first)).json() as ModelEditorDetail).model.name).toBe("First")

  const promoList = { inputMicrosPerMillion: 1250000, outputMicrosPerMillion: 4000000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
  const promoEndsAt = new Date(Date.now() + 3_600_000).toISOString()
  await runInWorkspace(owner, () => saveModelPricingVersion({
    modelId: first.id,
    rates: { ...promoList, inputMicrosPerMillion: 625000, outputMicrosPerMillion: 2000000 },
    contextTiers: [], serviceTiers: [],
    promotion: { endsAt: promoEndsAt, list: promoList, discounts: { input: 50, output: 50 } },
  }))
  const providerDetail = await fetch(new URL(`/api/admin/providers/${provider.id}`, base), { headers: { cookie, "x-rawroute-workspace-id": owner.id } })
  expect(providerDetail.status).toBe(200)
  const providerBody = await providerDetail.json() as { prices?: Record<string, ModelPriceSummary> }
  expect(providerBody.prices?.[first.id]).toEqual({
    inputMicrosPerMillion: 625000,
    outputMicrosPerMillion: 2000000,
    listInputMicrosPerMillion: 1250000,
    listOutputMicrosPerMillion: 4000000,
    promotionEndsAt: promoEndsAt,
  })
  expect(providerBody.prices?.[second.id]).toEqual({ inputMicrosPerMillion: 42, outputMicrosPerMillion: 20 })
  await runInWorkspace(owner, () => saveModelPricingVersion({
    modelId: first.id,
    rates: { ...promoList, inputMicrosPerMillion: 625000, outputMicrosPerMillion: 2000000 },
    contextTiers: [], serviceTiers: [],
    promotion: { endsAt: "2000-01-01T00:00:00.000Z", list: promoList, discounts: { input: 50, output: 50 } },
  }))
  const summaries = await runInWorkspace(owner, () => listActiveModelPriceSummaries([first.id, second.id]))
  expect(summaries[first.id]).toEqual({ inputMicrosPerMillion: 1250000, outputMicrosPerMillion: 4000000 })
  expect(summaries[second.id]).toEqual({ inputMicrosPerMillion: 42, outputMicrosPerMillion: 20 })
})
