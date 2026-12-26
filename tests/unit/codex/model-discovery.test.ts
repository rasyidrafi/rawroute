import { afterEach, beforeEach, expect, mock } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { testsInWorkspace } from "../../helpers/workspace-test"

const test = testsInWorkspace("default")
const mocks = { upstream: mock(), cache: new Map<string, string>() }
mock.module("../../../packages/platform/src/server/local-cache", () => ({
  localCacheGet: async (key: string) => mocks.cache.get(key),
  localCacheSet: async (key: string, value: string) => { mocks.cache.set(key, value); return true },
  localCacheSetIfAbsent: async (key: string, value: string) => { if (mocks.cache.has(key)) return false; mocks.cache.set(key, value); return true },
  localCacheCompareAndDelete: async (key: string, value: string) => mocks.cache.get(key) === value && mocks.cache.delete(key),
  localCacheDelete: async (...keys: string[]) => { keys.forEach(key => mocks.cache.delete(key)); return true },
}))

const { codexDiscoveryStatus, parseCodexModels, refreshCodexModels } = await import("../../../packages/gateway-ai/src/server/codex/model-discovery")
const { ensureCodexProvider } = await import("../../../packages/gateway-ai/src/server/codex/oauth")
const { registerCodexCredential, updateCodexCredential } = await import("../../../packages/gateway-ai/src/server/codex-credentials")
const { setCodexOAuthFetchForTests } = await import("../../../packages/gateway-ai/src/server/codex/login")
const { setCodexUpstreamFetchForTests } = await import("../../../packages/gateway-ai/src/server/codex/upstream")
const { _resetMemoryBackend, listProviderModels, reconcileDiscoveredModel, upsertModel, deleteModel, upsertAlias, listAliases } = await import("../../../packages/gateway-ai/src/server/store")
const { runInWorkspace } = await import("../../../packages/platform/src/server/workspace-context")
const { closeLocalDatabase, getSqliteDatabase } = await import("@rawroute/platform/server/database")
const { collectionPrefix } = await import("@rawroute/platform/server/storage-config")

let temporaryDirectory: string | undefined

beforeEach(async () => {
  await closeLocalDatabase()
  Object.assign(process.env, { NODE_ENV: "test", STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  _resetMemoryBackend()
  mocks.cache.clear()
  mock.clearAllMocks()
  mocks.upstream.mockImplementation(async () => Response.json({ models: [{ slug: "future-model", display_name: "Future model", visibility: "list", supported_in_api: true }] }))
  setCodexOAuthFetchForTests(undefined)
  setCodexUpstreamFetchForTests(mocks.upstream as unknown as typeof fetch)
})

afterEach(async () => {
  setCodexOAuthFetchForTests(undefined)
  setCodexUpstreamFetchForTests(undefined)
  await closeLocalDatabase()
  if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true })
  temporaryDirectory = undefined
})

async function useSqlite() {
  temporaryDirectory = await mkdtemp(join(tmpdir(), "codex-discovery-"))
  Object.assign(process.env, { STORAGE_BACKEND: "sqlite", SQLITE_PATH: join(temporaryDirectory, "test.sqlite") })
}

async function setup(options: { enabled?: boolean; expiresAt?: string; accountId?: string } = {}) {
  const provider = await ensureCodexProvider()
  const account = await registerCodexCredential(provider.id, {
    accountId: options.accountId || "acct-model-discovery",
    email: "codex@example.com",
    planType: "plus",
    name: "Account",
    secrets: {
      accessToken: "access-account-one",
      refreshToken: "refresh-account-one",
      idToken: "id-account-one",
      expiresAt: options.expiresAt || new Date(Date.now() + 60_000).toISOString(),
      lastRefresh: "2026-10-30T00:00:00.000Z",
    },
  })
  if (options.enabled === false) await updateCodexCredential(provider.id, account.id, { enabled: false })
  return { provider, account }
}

for (const backend of ["memory", "sqlite"]) {
  test(`Codex accepts only behavior edits and lets a linked catalog take over discovery (${backend})`, async () => {
    if (backend === "sqlite") await useSqlite()
    const { applyCatalog, getProvider } = await import("../../../packages/gateway-ai/src/server/store")
    const { POST } = await import("../../../packages/gateway-ai/src/server/routes/api/admin/providers/index")
    const { provider } = await setup()
    const save = (patch: Record<string, unknown>) => POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ provider: { originalId: provider.id, ...patch } }) }))
    expect(provider.supportPromptCacheKey).toBe(true)
    expect((await save({ supportPromptCacheKey: "false" })).status).toBe(400)
    expect((await save({ ...provider, prefix: "other", baseUrl: "https://other.example" })).status).toBe(400)
    const behavior = { supportPromptCacheKey: false, stripPromptCacheOptions: true, reasoningSummaries: true }
    expect((await save(behavior)).status).toBe(200)
    const original = await reconcileDiscoveredModel(provider.id, { gatewayModelId: "codex/a", upstreamModel: "a", name: "A", discovery: { stale: false, accountIds: ["acct"] }, fixedCatalogLink: { id: "openai/a", name: "A", source: "models.dev", provider: "openai" } })
    const entry = (id: string) => ({ id: `remote/${id}`, provider: "remote", name: id, source: "models.dev" as const, family: null, contextLimit: null, contextTiers: [], pricing: { inputMicrosPerMillion: 1, outputMicrosPerMillion: 1, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 } })
    const result = await applyCatalog(provider.id, { action: "link", providerId: "remote", autoEnable: false }, [entry("a"), entry("b"), entry("gpt-realtime")])
    expect(result).toMatchObject({ matched: 1, added: 1, conflicts: 1 })
    expect(await getProvider(provider.id)).toMatchObject({ ...behavior, prefix: "codex", baseUrl: provider.baseUrl, catalogLink: { providerId: "remote" } })
    await refreshCodexModels(true)
    expect(mocks.upstream).not.toHaveBeenCalled()
    const models = await listProviderModels(provider.id)
    const matched = models.find(model => model.id === original.id)
    expect(matched).toMatchObject({ source: "linked", linked: { catalogId: "remote/a", followPricing: true } })
    expect(matched?.fixedCatalogLink).toBeUndefined()
    expect(matched?.discovery).toBeUndefined()
    expect(models.find(model => model.upstreamModel === "b")?.enabled).toBe(false)
    await applyCatalog(provider.id, { action: "unlink" }, [])
    expect((await getProvider(provider.id))?.catalogLink).toBeUndefined()
    expect((await listProviderModels(provider.id)).find(model => model.id === original.id)?.source).toBe("custom")
  })
}

test("discovers direct Codex model slugs and preserves disabled model state", async () => {
  const { provider } = await setup()
  expect(await listProviderModels(provider.id)).toEqual([])
  expect(await refreshCodexModels()).toMatchObject({ added: 1 })
  const [model] = await listProviderModels(provider.id)
  expect(model).toMatchObject({ gatewayModelId: "codex/future-model", upstreamModel: "future-model", source: "discovered", enabled: true, discovery: { stale: false } })
  const [input, init] = mocks.upstream.mock.calls[0]!
  expect(new URL(String(input)).pathname).toBe("/backend-api/codex/models")
  expect(new URL(String(input)).searchParams.get("client_version")).toBeTruthy()
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer access-account-one")
  expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe("acct-model-discovery")

  await upsertModel(provider.id, { originalId: model!.id, enabled: false })
  await refreshCodexModels(true)
  expect(await listProviderModels(provider.id)).toMatchObject([{ id: model!.id, enabled: false }])
  await expect(deleteModel(provider.id, model!.id)).rejects.toThrow("disable")
  await expect(upsertModel(provider.id, { originalId: model!.id, upstreamModel: "changed" })).rejects.toThrow("managed automatically")
})

test("ordinary edits and rediscovery preserve model-owned fields and schedule", async () => {
  await useSqlite()
  const { provider } = await setup()
  const model = await reconcileDiscoveredModel(provider.id, { gatewayModelId: "codex/owned", name: "Owned", upstreamModel: "owned", discovery: { accountIds: [], stale: false } })
  const fields = { catalogReference: { id: "vendor/owned", source: "models.dev" as const }, requestDefaults: { payload: { temperature: 0 } } }
  const ref = getSqliteDatabase().collection(`${collectionPrefix()}_workspaces`).doc("default").collection("providers").doc(provider.id).collection("models").doc(model.id)
  await ref.set(fields, { merge: true })
  const { saveModelPricingVersion, getModelOwnedPricingAt } = await import("../../../packages/gateway-ai/src/server/model-pricing")
  await saveModelPricingVersion({ modelId: model.id, rates: { inputMicrosPerMillion: 5, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] })
  await upsertModel(provider.id, { originalId: model.id, enabled: false, catalogReference: { id: "ignored", source: "custom" } })
  const updated = await reconcileDiscoveredModel(provider.id, { gatewayModelId: "codex/owned", name: "Updated", upstreamModel: "owned", discovery: { accountIds: ["new"], stale: false } })
  expect(updated).toMatchObject({ id: model.id, enabled: false, ...fields })
  expect(await getModelOwnedPricingAt({ gatewayModelId: updated.gatewayModelId })).toMatchObject({ modelId: model.id, inputMicrosPerMillion: 5 })
})

test("filters models that are hidden or unsupported by the Codex API", () => {
  expect(parseCodexModels({ models: [
    { slug: "visible", display_name: "Visible", visibility: "list", supported_in_api: true },
    { slug: "hidden", visibility: "hidden", supported_in_api: true },
    { slug: "unsupported", visibility: "list", supported_in_api: false },
  ] })).toEqual(new Map([["visible", "Visible"]]))
})

test("protects virtual realtime models from admin writes and discovery", async () => {
  const { provider } = await setup()
  const { POST } = await import("../../../packages/gateway-ai/src/server/routes/api/admin/providers/by-provider/models/index")
  const { DELETE } = await import("../../../packages/gateway-ai/src/server/routes/api/admin/providers/by-provider/models/by-model/index")
  const save = (model: object) => POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ model }) }), { providerId: provider.id })
  expect((await save({ gatewayModelId: "gpt-realtime", name: "Shadow", upstreamModel: "other" })).status).toBe(400)
  expect((await save({ gatewayModelId: "other", name: "Shadow", upstreamModel: "gpt-realtime" })).status).toBe(400)
  expect((await DELETE(new Request("http://localhost"), { providerId: provider.id, modelId: encodeURIComponent("codex/gpt-realtime") })).status).toBe(400)
  mocks.upstream.mockResolvedValue(Response.json({ models: [{ slug: "gpt-realtime" }, { slug: "future-model" }] }))
  expect(await refreshCodexModels(true)).toMatchObject({ added: 1, skipped: 1 })
  expect((await listProviderModels(provider.id)).map(model => model.gatewayModelId)).toEqual(["codex/future-model"])
})

test("keeps disabled legacy realtime entries and permits re-enabling them", async () => {
  await useSqlite()
  const { provider } = await setup()
  const model = await upsertModel(provider.id, { gatewayModelId: "codex/legacy", name: "Legacy", upstreamModel: "legacy", enabled: false })
  const ref = getSqliteDatabase().collection(`${collectionPrefix()}_workspaces`).doc("default").collection("providers").doc(provider.id).collection("models").doc(model.id)
  await ref.set({ gatewayModelId: "codex/gpt-realtime", upstreamModel: "gpt-realtime" }, { merge: true })
  const { invalidateRoutingCaches } = await import("../../../packages/gateway-ai/src/server/store")
  invalidateRoutingCaches()
  await expect(upsertModel(provider.id, { originalId: model.id, name: "Changed" })).rejects.toThrow("Built-in realtime")
  await expect(deleteModel(provider.id, model.id)).rejects.toThrow("Built-in realtime")
  await refreshCodexModels(true)
  expect((await listProviderModels(provider.id)).find(entry => entry.id === model.id)?.enabled).toBe(false)
  await upsertModel(provider.id, { originalId: model.id, enabled: true })
  expect((await listProviderModels(provider.id)).find(entry => entry.id === model.id)?.enabled).toBe(true)
})

test("preserves a custom ID collision, including the internal writer's ownership check", async () => {
  const { provider } = await setup()
  const custom = await upsertModel(provider.id, { gatewayModelId: "codex/future-model", name: "My mapping", upstreamModel: "alternate", source: "custom", enabled: false })
  expect(await refreshCodexModels(true)).toMatchObject({ skipped: 1, added: 0 })
  expect(await listProviderModels(provider.id)).toEqual([custom])
  await expect(reconcileDiscoveredModel(provider.id, { gatewayModelId: custom.gatewayModelId, name: "Future", upstreamModel: "future-model", discovery: { accountIds: [], stale: false } })).rejects.toThrow("Custom model owns")
})

test("retains absent discovered records without breaking aliases", async () => {
  const { provider } = await setup()
  const old = await reconcileDiscoveredModel(provider.id, { gatewayModelId: "codex/old-model", name: "Old", upstreamModel: "old-model", discovery: { accountIds: [], stale: true } })
  await upsertAlias({ name: "Stable", alias: "stable", targetModelId: old.gatewayModelId })
  await refreshCodexModels(true)
  expect((await listProviderModels(provider.id)).find(entry => entry.id === old.id)).toMatchObject({ source: "discovered", discovery: { stale: true } })
  expect(await listAliases()).toMatchObject([{ targetModelId: old.gatewayModelId }])
  const { DELETE } = await import("../../../packages/gateway-ai/src/server/routes/api/admin/providers/by-provider/models/by-model/index")
  const remove = () => DELETE(new Request("http://localhost"), { providerId: provider.id, modelId: encodeURIComponent(old.id) })
  expect((await remove()).status).toBe(409)
  const { deleteAlias } = await import("../../../packages/gateway-ai/src/server/store")
  await deleteAlias((await listAliases())[0]!.id)
  expect((await remove()).status).toBe(200)
  expect((await listProviderModels(provider.id)).some(model => model.id === old.id)).toBe(false)
  mocks.upstream.mockImplementation(async () => Response.json({ models: [{ slug: "old-model" }] }))
  await refreshCodexModels(true)
  expect((await listProviderModels(provider.id)).find(model => model.gatewayModelId === old.gatewayModelId)?.discovery?.stale).toBe(false)
})

for (const payload of [{}, { models: [] }, { models: [{ slug: 42 }] }]) test(`keeps last-good data on invalid/empty catalogs: ${JSON.stringify(payload)}`, async () => {
  const { provider } = await setup()
  await refreshCodexModels(true)
  const saved = await listProviderModels(provider.id)
  mocks.upstream.mockResolvedValue(Response.json(payload))
  expect((await refreshCodexModels(true)).error).toBeTruthy()
  expect(await listProviderModels(provider.id)).toEqual(saved)
})

for (const backend of ["memory", "sqlite"] as const) test(`disabled accounts neither refresh nor invalidate discovery on ${backend}`, async () => {
  if (backend === "sqlite") await useSqlite()
  const { provider } = await setup({ enabled: false })
  const result = await refreshCodexModels(true)
  expect(result.error).toBeUndefined()
  expect(result.succeededAt).toBeTruthy()
  expect(mocks.upstream).not.toHaveBeenCalled()
  expect(await listProviderModels(provider.id)).toEqual([])
})

for (const backend of ["memory", "sqlite"] as const) test(`counts an expected expired-session refresh before discovery on ${backend}`, async () => {
  if (backend === "sqlite") await useSqlite()
  await setup({ expiresAt: new Date(Date.now() - 60_000).toISOString() })
  setCodexOAuthFetchForTests((async () => Response.json({ access_token: "fresh-access", refresh_token: "fresh-refresh", id_token: "fresh-id", expires_in: 3600 })) as unknown as typeof fetch)

  const result = await refreshCodexModels(true)

  expect(result.error).toBeUndefined()
  expect(result.added).toBe(1)
  const [, init] = mocks.upstream.mock.calls[0]!
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fresh-access")
})

test("keeps workspace discovery isolated", async () => {
  const { provider } = await setup()
  await runInWorkspace({ id: "other" }, async () => {
    const otherProvider = await ensureCodexProvider()
    await registerCodexCredential(otherProvider.id, {
      accountId: "acct-other-workspace",
      secrets: { accessToken: "other-access", refreshToken: "other-refresh", expiresAt: new Date(Date.now() + 60_000).toISOString() },
    })
    await refreshCodexModels(true)
    expect(await listProviderModels(otherProvider.id)).toHaveLength(1)
  })
  expect(await listProviderModels(provider.id)).toHaveLength(0)
  expect(mocks.upstream).toHaveBeenCalledTimes(1)
})

test("coalesces concurrent refreshes and respects freshness", async () => {
  await setup()
  await Promise.all([refreshCodexModels(), refreshCodexModels()])
  await refreshCodexModels()
  expect(mocks.upstream).toHaveBeenCalledTimes(1)
})

test("disabled accounts stop contributing availability without deleting models", async () => {
  const { provider, account } = await setup()
  await refreshCodexModels(true)
  await updateCodexCredential(provider.id, account.id, { enabled: false })
  await refreshCodexModels(true)
  expect(await listProviderModels(provider.id)).toMatchObject([{ enabled: true, discovery: { accountIds: [], stale: true } }])
  expect(mocks.upstream).toHaveBeenCalledTimes(1)

  await updateCodexCredential(provider.id, account.id, { enabled: true })
  mocks.upstream.mockResolvedValue(Response.json({ models: [{ slug: "hidden", visibility: "hidden" }] }))
  await refreshCodexModels(true)
  expect(await listProviderModels(provider.id)).toMatchObject([{ enabled: true, discovery: { accountIds: [], stale: true } }])
  expect(mocks.upstream).toHaveBeenCalledTimes(2)
})

for (const backend of ["memory", "sqlite"] as const) test(`rejects an account change during direct discovery on ${backend}`, async () => {
  if (backend === "sqlite") await useSqlite()
  const { provider, account } = await setup()
  mocks.upstream.mockImplementation(async () => {
    await updateCodexCredential(provider.id, account.id, { enabled: false })
    return Response.json({ models: [{ slug: "future-model" }] })
  })

  const result = await refreshCodexModels(true)

  expect(result.error).toContain("accounts changed")
  expect(await listProviderModels(provider.id)).toEqual([])
})

test("keeps last-good models and reports direct upstream failures", async () => {
  const { provider } = await setup()
  await refreshCodexModels(true)
  const saved = await listProviderModels(provider.id)
  mocks.upstream.mockRejectedValue(new Error("private upstream details"))
  const result = await refreshCodexModels(true)
  expect(result.error).toContain("Codex model discovery failed")
  expect(result.error).not.toContain("private upstream details")
  expect(result.succeededAt).toBeTruthy()
  expect(await listProviderModels(provider.id)).toMatchObject([{ gatewayModelId: "codex/future-model", enabled: true }])
  expect(await codexDiscoveryStatus()).toEqual(result)
  expect(await listProviderModels(provider.id)).toEqual(saved)
})

for (const backend of ["memory", "sqlite"] as const) test(`retains model associations for a failed account during partial discovery on ${backend}`, async () => {
  if (backend === "sqlite") await useSqlite()
  const { provider } = await setup()
  await registerCodexCredential(provider.id, {
    accountId: "acct-model-second",
    name: "Second account",
    secrets: { accessToken: "second-access", refreshToken: "second-refresh", expiresAt: new Date(Date.now() + 60_000).toISOString() },
  })
  mocks.upstream.mockImplementation(async (_input, init) => {
    const accountId = new Headers(init?.headers).get("chatgpt-account-id")
    return Response.json({ models: accountId === "acct-model-discovery"
      ? [{ slug: "shared-model" }, { slug: "first-only-model" }]
      : [{ slug: "shared-model" }] })
  })
  await refreshCodexModels(true)
  const initial = await listProviderModels(provider.id)
  const sharedInitially = initial.find(model => model.gatewayModelId === "codex/shared-model")!
  const firstOnly = initial.find(model => model.gatewayModelId === "codex/first-only-model")!
  const failedAccountId = firstOnly.discovery!.accountIds[0]!
  expect(sharedInitially.discovery?.accountIds).toHaveLength(2)
  expect(firstOnly.discovery).toMatchObject({ accountIds: [failedAccountId], stale: false })

  mocks.upstream.mockImplementation(async (_input, init) => {
    const accountId = new Headers(init?.headers).get("chatgpt-account-id")
    if (accountId === "acct-model-discovery") throw new Error("private upstream failure")
    return Response.json({ models: [{ slug: "shared-model" }] })
  })
  const partial = await refreshCodexModels(true)
  const models = await listProviderModels(provider.id)
  const shared = models.find(model => model.gatewayModelId === "codex/shared-model")!
  const retained = models.find(model => model.gatewayModelId === "codex/first-only-model")!
  expect(partial.error).toContain("failed for one account")
  expect(shared.discovery).toMatchObject({ accountIds: expect.arrayContaining([failedAccountId]), stale: false })
  expect(retained.discovery).toMatchObject({ accountIds: [failedAccountId], stale: true })
})

test("rejects malformed Codex model IDs", () => {
  expect(() => parseCodexModels({ models: [{ slug: "bad id" }] })).toThrow("Invalid")
})

const modelsDevCatalog = {
  openai: {
    name: "OpenAI",
    models: {
      "gpt-5.5": {
        name: "GPT-5.5",
        family: "gpt",
        cost: { text: { input: { price: 5, cache: { read: 0.5 } }, output: { price: 30 } } },
        limit: { context: 1_050_000 },
      },
    },
  },
}

test("fixed catalog link follows the exact OpenAI match and locks catalog and pricing", async () => {
  const { saveModelEditor } = await import("../../../packages/gateway-ai/src/server/model-configurations")
  const { listModelPricingVersions, getModelOwnedPricingAt } = await import("../../../packages/gateway-ai/src/server/model-pricing")
  const { clearModelsDevCanonicalCache } = await import("../../../packages/gateway-ai/src/server/models-dev")
  const { isFixedCatalogModel } = await import("../../../packages/gateway-ai/src/contracts/catalog")
  const originalFetch = globalThis.fetch
  clearModelsDevCanonicalCache()
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.href === "https://models.dev/experimental/v2.0/api.json") return Response.json(modelsDevCatalog)
    return originalFetch(input)
  }) as typeof fetch
  try {
    const { provider } = await setup()
    mocks.upstream.mockResolvedValue(Response.json({ models: [
      { slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", supported_in_api: true },
      { slug: "future-model", display_name: "Future model", visibility: "list", supported_in_api: true },
    ] }))
    expect(await refreshCodexModels(true)).toMatchObject({ added: 2 })
    const models = await listProviderModels(provider.id)
    const fixed = models.find(model => model.gatewayModelId === "codex/gpt-5.5")!
    const unmatched = models.find(model => model.gatewayModelId === "codex/future-model")!
    expect(fixed.fixedCatalogLink).toMatchObject({ id: "openai/gpt-5.5", source: "models.dev", provider: "openai" })
    expect(isFixedCatalogModel(fixed)).toBe(true)
    expect(unmatched.fixedCatalogLink).toBeUndefined()
    expect(isFixedCatalogModel(unmatched)).toBe(false)
    // Catalog pricing is persisted as the local version for the fixed model.
    expect(await getModelOwnedPricingAt({ gatewayModelId: "codex/gpt-5.5" })).toMatchObject({ inputMicrosPerMillion: 5_000_000, outputMicrosPerMillion: 30_000_000 })
    expect((await listModelPricingVersions(fixed.id)).length).toBeGreaterThan(0)
    // Second refresh is idempotent: no duplicate pricing versions.
    expect(await refreshCodexModels(true)).toMatchObject({ added: 0 })
    expect((await listModelPricingVersions(fixed.id))).toHaveLength(1)

    const customPricing = { rates: { inputMicrosPerMillion: 1, outputMicrosPerMillion: 1, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] }
    await expect(saveModelEditor(provider.id, fixed.id, {}, { pricing: customPricing })).rejects.toThrow("follow the fixed catalog link")
    await expect(saveModelEditor(provider.id, fixed.id, {}, { catalogReference: null })).rejects.toThrow("follow the fixed catalog link")
    await expect(saveModelEditor(provider.id, fixed.id, {}, { catalogReference: { source: "models.dev", id: "openai/gpt-5.5" } })).rejects.toThrow("follow the fixed catalog link")
    await expect(upsertModel(provider.id, { originalId: fixed.id, name: "Renamed" })).rejects.toThrow("Fixed catalog link")
    // Request defaults stay editable.
    const withDefaults = await saveModelEditor(provider.id, fixed.id, {}, { requestDefaults: { payload: { temperature: 0.2 } } })
    expect(withDefaults.requestDefaults?.payload).toEqual({ temperature: 0.2 })
    expect(withDefaults.fixedCatalogLink?.id).toBe("openai/gpt-5.5")
    // Unmatched discovered model: catalog reference and pricing stay editable.
    await saveModelEditor(provider.id, unmatched.id, {}, { catalogReference: { source: "custom", id: "local/future" }, pricing: customPricing })
    const refetched = (await listProviderModels(provider.id)).find(model => model.id === unmatched.id)!
    expect(refetched.catalogReference?.id).toBe("local/future")
  } finally {
    globalThis.fetch = originalFetch
    clearModelsDevCanonicalCache()
  }
})

test("custom models stay fully editable and a gone discovered model unlocks and deletes", async () => {
  const { saveModelEditor } = await import("../../../packages/gateway-ai/src/server/model-configurations")
  const { clearModelsDevCanonicalCache } = await import("../../../packages/gateway-ai/src/server/models-dev")
  const { isFixedCatalogModel, canRemoveManagedModel } = await import("../../../packages/gateway-ai/src/contracts/catalog")
  const originalFetch = globalThis.fetch
  clearModelsDevCanonicalCache()
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.href === "https://models.dev/experimental/v2.0/api.json") return Response.json(modelsDevCatalog)
    return originalFetch(input)
  }) as typeof fetch
  try {
    const { provider } = await setup()
    mocks.upstream.mockResolvedValue(Response.json({ models: [{ slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", supported_in_api: true }] }))
    await refreshCodexModels(true)
    const [fixed] = await listProviderModels(provider.id)
    expect(isFixedCatalogModel(fixed)).toBe(true)
    expect(canRemoveManagedModel(fixed)).toBe(false)
    await expect(deleteModel(provider.id, fixed!.id)).rejects.toThrow("still listed")

    // Manual custom model on the same provider remains fully editable.
    const custom = await upsertModel(provider.id, { gatewayModelId: "codex/manual", name: "Manual", upstreamModel: "manual-upstream", source: "custom" })
    const editedCustom = await saveModelEditor(provider.id, custom.id, { name: "Manual edited" }, { catalogReference: { source: "custom", id: "local/manual" } })
    expect(editedCustom.name).toBe("Manual edited")
    expect(editedCustom.catalogReference?.id).toBe("local/manual")

    // Resync without the slug: the model is gone, fixed link no longer applies.
    mocks.upstream.mockResolvedValue(Response.json({ models: [{ slug: "other-model", display_name: "Other", visibility: "list", supported_in_api: true }] }))
    await refreshCodexModels(true)
    const gone = (await listProviderModels(provider.id)).find(model => model.id === fixed!.id)!
    expect(gone.discovery).toMatchObject({ stale: true, accountIds: [] })
    expect(isFixedCatalogModel(gone)).toBe(false)
    expect(canRemoveManagedModel(gone)).toBe(true)
    // Metadata and catalog fields are editable again.
    const edited = await saveModelEditor(provider.id, gone.id, { name: "Renamed gone" }, { catalogReference: { source: "custom", id: "local/gone" } })
    expect(edited.name).toBe("Renamed gone")
    expect(edited.fixedCatalogLink).toBeUndefined()
    expect(edited.catalogReference?.id).toBe("local/gone")
    // And it can be deleted.
    await deleteModel(provider.id, gone.id)
    expect((await listProviderModels(provider.id)).some(model => model.id === gone.id)).toBe(false)
  } finally {
    globalThis.fetch = originalFetch
    clearModelsDevCanonicalCache()
  }
})
