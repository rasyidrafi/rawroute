import "../../apps/console/src/server/composition"
import { beforeEach, expect, test } from "bun:test"
import { testsInWorkspace } from "../helpers/workspace-test"
const workspaceTest = testsInWorkspace("routing-tests")
import { saveModelPricingVersion } from "../../packages/gateway-ai/src/server/model-pricing"
import { GET as listCombosRoute, POST } from "../../packages/gateway-ai/src/server/routes/api/admin/combos/index"
import { _resetMemoryBackend, listCombos, upsertCombo, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import { createWorkspace, listWorkspaces, resetWorkspacesForTests } from "../../packages/platform/src/server/runtime"
import { runInWorkspace } from "../../packages/platform/src/server/workspace-context"
import { listSharedModelsForRecipient, resetModelSharesForTests, setModelShareTargets } from "../../packages/gateway-ai/src/server/model-shares"
import { resolveGatewayModel } from "../../packages/gateway-ai/src/server/gateway/model-resolution"
import { catalogModels } from "../../packages/gateway-ai/src/contracts/catalog"
import type { ComboMember, ModelCombo } from "../../packages/gateway-ai/src/contracts/domain"
import { resetAnalyticsForTests, setBudgetBypassEnabled } from "../../packages/gateway-ai/src/server/analytics"

beforeEach(async () => {
  process.env.STORAGE_BACKEND = "memory"
  _resetMemoryBackend()
  resetModelSharesForTests()
  resetAnalyticsForTests()
  await resetWorkspacesForTests()
})

function save(members: ComboMember[], originalId?: string) {
  return POST(new Request("http://localhost/api/admin/combos", { method: "POST", body: JSON.stringify({ combo: { combo: "my-model", name: "My model", members, originalId } }) }))
}

workspaceTest("combo list projects provider names for picker grouping", async () => {
  const provider = await upsertProvider({ name: "Atlas", prefix: "atlas", baseUrl: "https://example.test", protocol: "openai-chat", authType: "none", enabled: true })
  const model = await upsertModel(provider.id, { name: "Twin", gatewayModelId: "atlas/twin", upstreamModel: "twin", enabled: true })
  const response = await listCombosRoute()
  expect(response.status).toBe(200)
  const payload = await response.json() as { models: Array<{ gatewayModelId: string; providerId: string; providerName: string | null }> }
  expect(payload.models.find((entry) => entry.gatewayModelId === model.gatewayModelId)).toMatchObject({ providerId: provider.id, providerName: "Atlas" })
})

workspaceTest("one-model aliases can grow into fallback combos and reject empty membership", async () => {
  const provider = await upsertProvider({ name: "Test", prefix: "test", baseUrl: "https://example.test", protocol: "openai-chat", authType: "none", enabled: true })
  const first = await upsertModel(provider.id, { name: "First", gatewayModelId: "test/first", upstreamModel: "first", enabled: true })
  const second = await upsertModel(provider.id, { name: "Second", gatewayModelId: "test/second", upstreamModel: "second", enabled: true })
  const response = await save([{ modelId: first.gatewayModelId }])
  expect(response.status).toBe(200)
  const { combo } = await response.json() as { combo: ModelCombo }
  expect(combo.members).toHaveLength(1)
  expect((await save([{ modelId: first.gatewayModelId }, { modelId: second.gatewayModelId }], combo.id)).status).toBe(200)
  expect((await listCombos())[0].members).toHaveLength(2)
  expect((await save([], combo.id)).status).toBe(400)
  expect((await listCombos())[0].members).toHaveLength(2)
})

workspaceTest("preserves a legacy unconfigured tier on ordinary save without allowing new selections", async () => {
  const provider = await upsertProvider({ name: "Fast provider", prefix: "fast", baseUrl: "https://example.test/v1", protocol: "openai-chat", authType: "none", enabled: true })
  const model = await upsertModel(provider.id, { name: "Fast model", gatewayModelId: "fast/model", upstreamModel: "model", enabled: true })
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch
  try {
    expect((await save([{ modelId: model.gatewayModelId, serviceTier: "fast" }])).status).toBe(400)
    const existing = await upsertCombo({ combo: "my-model", name: "My model", members: [{ modelId: model.gatewayModelId, serviceTier: "fast" }] })
    const response = await save(existing.members, existing.id)
    expect(response.status).toBe(200)
    const { combo } = await response.json() as { combo: ModelCombo }
    expect(combo.members[0]).toMatchObject({ serviceTier: "fast", validation: { status: "verified" } })
    const priority = await upsertCombo({ combo: "my-model", name: "My model", originalId: combo.id, members: [{ modelId: model.gatewayModelId, serviceTier: "priority" }] })
    expect((await save(priority.members, priority.id)).status).toBe(200)
  } finally {
    globalThis.fetch = originalFetch
  }
})

workspaceTest("configured tier names matching policy modes save and reach the provider", async () => {
  const provider = await upsertProvider({ name: "Tiers", prefix: "tiers", baseUrl: "https://example.test/v1", protocol: "openai-chat", authType: "none", enabled: true })
  const model = await upsertModel(provider.id, { name: "Model", gatewayModelId: "tiers/model", upstreamModel: "model", enabled: true })
  const rates = { inputMicrosPerMillion: 1, outputMicrosPerMillion: 1, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
  await saveModelPricingVersion({ modelId: model.id, rates, contextTiers: [], serviceTiers: ["inherit", "provider-default"].map(serviceTier => ({ serviceTier, ...rates, contextTiers: [] })) })
  const originalFetch = globalThis.fetch
  const sent: string[] = []
  globalThis.fetch = (async (_input, init) => { sent.push(JSON.parse(String(init?.body)).service_tier); return new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }) }) as typeof fetch
  try {
    for (const tier of ["inherit", "provider-default"]) {
      const response = await save([{ modelId: model.gatewayModelId, serviceTier: `tier:${tier}` }], (await listCombos())[0]?.id)
      expect(response.status).toBe(200)
      expect(sent.at(-1)).toBe(tier)
      expect((await listCombos())[0].members[0].serviceTier).toBe(`tier:${tier}`)
    }
  } finally { globalThis.fetch = originalFetch }
})

test("shared-only combos resolve and appear in the catalog only with an active recipient grant", async () => {
  const owner = (await listWorkspaces())[0]
  const recipient = await createWorkspace("Recipient")
  const stranger = await createWorkspace("Stranger")
  const model = await runInWorkspace(owner, async () => {
    const provider = await upsertProvider({ name: "Codex", prefix: "codex", baseUrl: "https://example.test", protocol: "openai-responses", authType: "none", enabled: true })
    return upsertModel(provider.id, { name: "Shared", gatewayModelId: "codex/shared", upstreamModel: "shared", enabled: true })
  })
  await runInWorkspace(owner, () => setModelShareTargets(model.id, [recipient.id]))
  const [shared] = await runInWorkspace(recipient, listSharedModelsForRecipient)
  const member = { modelId: shared.qualifiedModelId, sharedModelId: shared.id }
  await runInWorkspace(recipient, async () => {
    expect((await save([member])).status).toBe(200)
    expect(await resolveGatewayModel(member.modelId, member.sharedModelId)).toMatchObject({ shared: { consumerWorkspaceId: recipient.id, ownerWorkspaceId: owner.id } })
    expect(catalogModels([], [], [], await listCombos(), [shared]).map((entry) => entry.id)).toEqual(["my-model"])
  })
  await runInWorkspace(stranger, async () => {
    expect((await save([member])).status).toBe(400)
    await expect(resolveGatewayModel(member.modelId, member.sharedModelId)).rejects.toThrow("Shared model is no longer available")
  })
  await runInWorkspace(owner, () => setModelShareTargets(model.id, []))
  await runInWorkspace(recipient, async () => {
    expect((await save([member])).status).toBe(400)
    await expect(resolveGatewayModel(member.modelId, member.sharedModelId)).rejects.toThrow("Shared model is no longer available")
    expect(catalogModels([], [], [], await listCombos(), await listSharedModelsForRecipient())).toEqual([])
  })
})

test("paused conditional shares remain configurable but cannot resolve or appear in the request catalog", async () => {
  const owner = (await listWorkspaces())[0]
  const recipient = await createWorkspace("Recipient")
  await runInWorkspace(owner, async () => {
    const provider = await upsertProvider({ name: "Custom", prefix: "custom", baseUrl: "https://example.test", protocol: "openai-responses", authType: "none", enabled: true })
    const model = await upsertModel(provider.id, { name: "Shared", gatewayModelId: "custom/shared", upstreamModel: "shared", enabled: true })
    await setModelShareTargets(model.id, [recipient.id], [recipient.id])
  })
  const [shared] = await runInWorkspace(recipient, listSharedModelsForRecipient)
  const member = { modelId: shared.qualifiedModelId, sharedModelId: shared.id }
  await runInWorkspace(recipient, async () => {
    expect(shared.status).toBe("paused")
    const response = await save([member])
    expect(response.status).toBe(200)
    const { combo } = await response.json() as { combo: ModelCombo }
    expect((await save([member], combo.id)).status).toBe(200)
    expect(catalogModels([], [], [], await listCombos(), await listSharedModelsForRecipient())).toEqual([])
    await expect(resolveGatewayModel(member.modelId, member.sharedModelId)).rejects.toThrow("Shared model is no longer available")
  })
  await runInWorkspace(owner, () => setBudgetBypassEnabled(true))
  await runInWorkspace(recipient, async () => {
    expect(catalogModels([], [], [], await listCombos(), await listSharedModelsForRecipient()).map(model => model.id)).toEqual(["my-model"])
    expect(await resolveGatewayModel(member.modelId, member.sharedModelId)).toMatchObject({ shared: { ownerWorkspaceId: owner.id } })
  })
})
