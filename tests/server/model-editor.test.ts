import { afterEach, expect, test } from "bun:test"
import type { Server } from "bun"
import { apiRoutes } from "../../apps/console/src/server/routes"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { createSession, createWorkspace, identity, resetWorkspacesForTests, updateMeta } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { _resetMemoryBackend, deleteAlias, deleteCombo, upsertAlias, upsertCombo, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import { listSharedModelsForRecipient, resetModelSharesForTests, setModelShareTargets } from "../../packages/gateway-ai/src/server/model-shares"
import { createPricingGroup, listActiveModelPriceSummaries, saveModelPricingVersion, updatePricingGroup } from "../../packages/gateway-ai/src/server/model-pricing"
import type { Model, ModelEditorDetail, ModelEditorList, ModelPriceSummary } from "../../packages/gateway-ai/src/contracts"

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

for (const backend of ["memory", "sqlite"] as const) test(`${backend}: editor HTTP saves and reads only local models atomically`, async () => {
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
  const secondResponse = await call(owner.id, { providerId: provider.id, identity: { name: "Second", gatewayModelId: "second", upstreamModel: "second" }, patch: {} })
  expect(secondResponse.status).toBe(200)
  const second = (await secondResponse.json() as { model: Model }).model
  const singleResponse = await call(owner.id, { providerId: provider.id, identity: { name: "solo", gatewayModelId: "solo", upstreamModel: "solo" }, patch: { pricing } })
  const solo = (await singleResponse.json() as { model: Model }).model
  const beforeRename = await (await call(owner.id)).json() as ModelEditorList
  const soloGroup = beforeRename.groups.find(group => group.memberModelIds.includes(solo.id))!
  expect((await call(owner.id, { providerId: provider.id, modelId: solo.id, identity: { gatewayModelId: "solo-renamed" }, patch: {} })).status).toBe(200)
  const afterRename = await (await call(owner.id)).json() as ModelEditorList
  expect(afterRename.groups.filter(group => group.memberModelIds.includes(solo.id))).toHaveLength(1)
  expect(afterRename.groups.find(group => group.id === soloGroup.id)).toBeUndefined()
  expect(afterRename.prices[solo.id]).toEqual({ inputMicrosPerMillion: 10, outputMicrosPerMillion: 20 })
  await runInWorkspace(owner, async () => { const { deleteModel } = await import("../../packages/gateway-ai/src/server/store"); await deleteModel(provider.id, solo.id) })
  const afterDelete = await (await call(owner.id)).json() as ModelEditorList
  expect(afterDelete.groups.flatMap(group => group.memberModelIds)).not.toContain(solo.id)
  await runInWorkspace(owner, async () => {
    for (const group of afterDelete.groups.filter(group => group.memberModelIds.includes(first.id) || group.memberModelIds.includes(second.id))) await updatePricingGroup(group.id, [])
  })
  await runInWorkspace(owner, () => createPricingGroup("Manual", [first.id, second.id], null))
  const initialList = await (await call(owner.id)).json() as ModelEditorList
  expect(initialList.groups.find(group => group.name === "Manual")?.memberModelIds).toEqual(expect.arrayContaining([first.id, second.id]))
  expect(initialList.prices[first.id]).toEqual({ inputMicrosPerMillion: 10, outputMicrosPerMillion: 20 })
  expect(initialList.prices[second.id]).toBeUndefined()
  const groupWrite = (body: unknown) => fetch(new URL("/api/admin/model-pricing", base), { method: "POST", headers: { cookie, origin: base.origin, "content-type": "application/json", "x-rawroute-workspace-id": owner.id }, body: JSON.stringify(body) })
  expect((await groupWrite({ action: "update-group", groupId: initialList.groups[0].id, modelIds: [], canonicalModelId: "forbidden" })).status).toBe(400)
  expect((await groupWrite({ action: "save-version", groupId: initialList.groups[0].id })).status).toBe(400)
  const detail = async (model: Model, workspace = owner.id) => call(workspace, undefined, `?providerId=${encodeURIComponent(provider.id)}&modelId=${encodeURIComponent(model.id)}`)
  let read = await (await detail(first)).json() as ModelEditorDetail
  expect(read.model.catalogReference?.id).toBe("vendor/full-id")
  expect(read.currentVersion?.inputMicrosPerMillion).toBe(10)
  expect((await call(owner.id, { reviewedTargets: [{ providerId: provider.id, modelId: second.id, expected: { catalogReference: null, pricingVersionId: null }, patch: { catalogReference: { source: "custom", id: "linked" } } }] })).status).toBe(200)
  let secondUnpriced = await (await detail(second)).json() as ModelEditorDetail
  expect(secondUnpriced.currentVersion).toBeNull()
  expect(secondUnpriced.versions).toHaveLength(0)
  expect((await call(owner.id, { reviewedTargets: [{ providerId: provider.id, modelId: second.id, expected: { catalogReference: { source: "custom", id: "linked" }, pricingVersionId: null }, patch: { catalogReference: null } }] })).status).toBe(200)
  secondUnpriced = await (await detail(second)).json() as ModelEditorDetail
  expect(secondUnpriced.model.catalogReference).toBeUndefined()
  const jobsCall = (workspace: string | undefined, body?: unknown, suffix = "") => fetch(new URL(`/api/admin/model-pricing/jobs${suffix}`, base), { method: body === undefined ? "GET" : "POST", headers: { cookie, origin: base.origin, "content-type": "application/json", ...(workspace ? { "x-rawroute-workspace-id": workspace } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  expect((await jobsCall(undefined)).status).toBe(400)
  expect((await jobsCall(recipient.id, { modelId: first.id, versionId: read.currentVersion!.id })).status).toBe(400)
  expect((await jobsCall(owner.id, { modelId: first.id, versionId: read.currentVersion!.id, migrationProven: true })).status).toBe(400)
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
  const admin = await fetch(new URL("/api/admin/model-pricing", base), { headers: { cookie, "x-rawroute-workspace-id": owner.id } })
  expect(admin.status).toBe(200)
  assertPublic(await admin.json())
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
  const targets = [first, second].map(model => ({ providerId: provider.id, modelId: model.id }))
  expect((await call(owner.id, { targets: [targets[0], { providerId: provider.id, modelId: "missing" }], patch: { catalogReference: { id: "custom/group", source: "custom" }, pricing } })).status).toBe(400)
  expect((await (await detail(first)).json() as ModelEditorDetail).model.catalogReference).toBeUndefined()
  expect((await call(owner.id, { targets, patch: { catalogReference: { id: "custom/group", source: "custom" }, pricing } })).status).toBe(200)
  expect((await (await detail(first)).json() as ModelEditorDetail).versions).toHaveLength(1)
  expect((await (await detail(second)).json() as ModelEditorDetail).currentVersion?.inputMicrosPerMillion).toBe(10)
  expect((await call(owner.id, { targets, patch: { requestDefaults: { reasoning: { mode: "override", effort: "high" }, payload: { temperature: 0.5 } } } })).status).toBe(200)
  expect((await call(owner.id, { providerId: provider.id, modelId: first.id, identity: {}, patch: { requestDefaults: { payload: {} } } })).status).toBe(200)
  expect((await (await detail(first)).json() as ModelEditorDetail).model.requestDefaults).toEqual({ reasoning: { mode: "override", effort: "high" } })
  expect((await call(owner.id, { targets, patch: { requestDefaults: { reasoning: null } } })).status).toBe(200)
  expect((await (await detail(first)).json() as ModelEditorDetail).model.requestDefaults).toBeUndefined()
  expect((await (await detail(second)).json() as ModelEditorDetail).model.requestDefaults).toEqual({ payload: { temperature: 0.5 } })
  expect((await call(owner.id, { targets, patch: { requestDefaults: { payload: null } } })).status).toBe(200)
  expect((await (await detail(second)).json() as ModelEditorDetail).model.requestDefaults).toBeUndefined()
  const firstBeforeReview = await (await detail(first)).json() as ModelEditorDetail
  const secondBeforeReview = await (await detail(second)).json() as ModelEditorDetail
  const reviewedTargets = [firstBeforeReview, secondBeforeReview].map((entry, index) => ({
    providerId: provider.id, modelId: entry.model.id,
    expected: { catalogReference: { source: "custom", id: "custom/group" }, pricingVersionId: entry.currentVersion!.id },
    patch: { pricing: { ...pricing, rates: { ...pricing.rates, inputMicrosPerMillion: index ? 42 : 31 } } },
  }))
  for (const expected of [
    { ...reviewedTargets[1].expected, pricingVersionId: "stale" },
    { ...reviewedTargets[1].expected, catalogReference: { source: "custom", id: "stale" } },
  ]) {
    expect((await call(owner.id, { reviewedTargets: [reviewedTargets[0], { ...reviewedTargets[1], expected }] })).status).toBe(400)
    expect(await (await detail(first)).json()).toEqual(firstBeforeReview)
    expect(await (await detail(second)).json()).toEqual(secondBeforeReview)
  }
  expect((await call(owner.id, { reviewedTargets: [reviewedTargets[0], reviewedTargets[0]] })).status).toBe(400)
  expect((await call(owner.id, { reviewedTargets: [reviewedTargets[0], { ...reviewedTargets[1], providerId: "foreign" }] })).status).toBe(400)
  expect((await call(owner.id, { reviewedTargets: [reviewedTargets[0], { ...reviewedTargets[1], patch: { pricing: { ...pricing, rates: { ...pricing.rates, inputMicrosPerMillion: -1 } } } }] })).status).toBe(400)
  expect((await call(owner.id, { reviewedTargets, patch: {} })).status).toBe(400)
  expect(await (await detail(first)).json()).toEqual(firstBeforeReview)
  expect(await (await detail(second)).json()).toEqual(secondBeforeReview)
  const reviewed = await call(owner.id, { reviewedTargets })
  expect(reviewed.status).toBe(200)
  expect((await reviewed.json() as { models: Model[] }).models.map(model => model.id)).toEqual([first.id, second.id])
  const firstAfterReview = await (await detail(first)).json() as ModelEditorDetail
  const secondAfterReview = await (await detail(second)).json() as ModelEditorDetail
  expect(firstAfterReview.currentVersion?.inputMicrosPerMillion).toBe(31)
  expect(secondAfterReview.currentVersion?.inputMicrosPerMillion).toBe(42)
  expect((await call(owner.id, { reviewedTargets: [{ ...reviewedTargets[0], expected: { catalogReference: { source: "custom", id: "custom/group" }, pricingVersionId: firstAfterReview.currentVersion!.id }, patch: { catalogReference: null } }] })).status).toBe(200)
  const unlinked = await (await detail(first)).json() as ModelEditorDetail
  expect(unlinked.model.catalogReference).toBeUndefined()
  expect(unlinked.versions).toEqual(firstAfterReview.versions)
  expect((await call(owner.id, { providerId: provider.id, modelId: first.id, identity: {}, patch: { catalogReference: { source: "custom", id: "custom/group" }, pricing } })).status).toBe(200)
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
  const list = await (await call(owner.id)).json() as ModelEditorList
  expect(list.models.map(model => model.id).sort()).toEqual([first.id, second.id].sort())
  expect(list.providers.some(entry => entry.id === provider.id)).toBe(true)
  expect(list.groups.some(group => group.name === "Manual" && group.memberModelIds.includes(first.id))).toBe(true)
  await runInWorkspace(owner, () => setModelShareTargets(first.id, [recipient.id]))
  const [shared] = await runInWorkspace(recipient, listSharedModelsForRecipient)
  expect(shared).toBeDefined()
  const recipientProvider = await runInWorkspace(recipient, () => upsertProvider({ name: "Recipient", prefix: "recipient", baseUrl: "https://example.test", protocol: "openai-chat", authType: "none" }))
  const recipientAdded = await call(recipient.id, { providerId: recipientProvider.id, identity: { name: "Local", gatewayModelId: "local", upstreamModel: "local" }, patch: {} })
  const recipientModel = (await recipientAdded.json() as { model: Model }).model
  expect((await call(recipient.id, { reviewedTargets: [
    { providerId: recipientProvider.id, modelId: recipientModel.id, expected: { catalogReference: null, pricingVersionId: null }, patch: { pricing } },
    { providerId: provider.id, modelId: shared.id, expected: { catalogReference: null, pricingVersionId: null }, patch: { pricing } },
  ] })).status).toBe(400)
  const recipientDetail = await (await call(recipient.id, undefined, `?providerId=${encodeURIComponent(recipientProvider.id)}&modelId=${encodeURIComponent(recipientModel.id)}`)).json() as ModelEditorDetail
  expect(recipientDetail.currentVersion).toBeNull()
  blocked = await call(owner.id, renameRequest)
  expect(blocked.status).toBe(400)
  expect((await (await detail(first)).json() as ModelEditorDetail).model.gatewayModelId).toBe("owner/renamed")
  await runInWorkspace(owner, () => setModelShareTargets(first.id, []))
  expect((await call(owner.id, { providerId: provider.id, modelId: first.id, identity: { gatewayModelId: "independent" }, patch: {} })).status).toBe(200)
  expect((await detail(first, recipient.id)).status).toBe(404)
  expect((await call(recipient.id, { targets: [{ providerId: provider.id, modelId: shared.id }], patch: { catalogReference: null } })).status).toBe(400)
  expect((await call(recipient.id, { reviewedTargets: [{ providerId: provider.id, modelId: shared.id, expected: { catalogReference: null, pricingVersionId: null }, patch: { catalogReference: null } }] })).status).toBe(400)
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
  const listWithPromo = await (await call(owner.id)).json() as ModelEditorList
  expect(listWithPromo.prices[first.id]).toEqual(providerBody.prices![first.id])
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
