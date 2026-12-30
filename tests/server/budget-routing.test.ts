import "../../apps/console/src/server/composition"
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { testsInWorkspace } from "../helpers/workspace-test"
const workspaceTest = testsInWorkspace("default")
import { _resetMemoryBackend, createApiKey, upsertAlias, upsertCombo, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import { getBudgetRequestState, getBudgetRows, listRequestLogs, recordGatewayUsage, repriceExactUsageEvent, resetAnalyticsForTests, setBudgetBeyondLimitsSettings, setBudgetBypassEnabled, setBudgetUnlimitedSettings, upsertBudget } from "../../packages/gateway-ai/src/server/analytics"
import { proxyGatewayRequest, setGatewayRetryOptionsForTests } from "../../packages/gateway-ai/src/server/gateway/gateway"
import { RetryTraffic } from "../../packages/gateway-ai/src/server/gateway/retry-traffic"
import { saveModelPricingVersion } from "../../packages/gateway-ai/src/server/model-pricing"
import { createWorkspace, listWorkspaces, resetWorkspacesForTests } from "../../packages/platform/src/server/runtime"
import { listSharedModelsForRecipient, resetModelSharesForTests, setModelShareTargets } from "../../packages/gateway-ai/src/server/model-shares"
import { groupRequestLogEvents } from "../../packages/gateway-ai/src/contracts/request-logs"
import { runInWorkspace } from "../../packages/platform/src/server/workspace-context"
import { drainBackgroundTasks } from "../../packages/platform/src/server/background-tasks"
import { activeGatewayExecutions } from "../../packages/gateway-ai/src/server/gateway/admission"

const fetchTarget: { fetch: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch> } = globalThis
let upstream = spyOn(fetchTarget, "fetch")
beforeEach(async () => {
  process.env.STORAGE_BACKEND = "memory"
  _resetMemoryBackend()
  resetAnalyticsForTests()
  resetModelSharesForTests()
  await resetWorkspacesForTests()
  let now = 0
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async ms => { now += ms } })
  upstream = spyOn(fetchTarget, "fetch")
  upstream.mockClear()
  upstream.mockImplementation(async () => Response.json({ id: "response", output: [], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } }))
})
afterEach(() => {
  upstream.mockRestore()
  setGatewayRetryOptionsForTests()
})

async function pricedModel(id: string) {
  const provider = await upsertProvider({ name: id, prefix: id, baseUrl: `https://${id}.example.test/v1`, protocol: "openai-responses", authType: "none", enabled: true })
  const model = await upsertModel(provider.id, { name: id, gatewayModelId: `${id}/model`, upstreamModel: id, enabled: true })
  await saveModelPricingVersion({ modelId: model.id, rates: { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] })
  return model
}
async function exhaust(keyId: string, model: Awaited<ReturnType<typeof pricedModel>>) {
  await upsertBudget({ apiKeyId: keyId, weeklyLimitMicros: 1, enabled: true })
  await recordGatewayUsage({ gatewayKeyId: keyId, providerModelId: model.id, gatewayModelId: model.gatewayModelId, protocol: "openai-responses", startedAt: new Date().toISOString(), status: 200, durationMs: 1, metrics: { input: 2 } })
}
function request(key: string, model: string) {
  return new Request("http://localhost/v1/responses", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ model, input: "Hello" }) })
}

workspaceTest("unpriced LLM requests remain blocked for budgeted keys", async () => {
  const provider = await upsertProvider({ name: "Unpriced", prefix: "unpriced", baseUrl: "https://example.test/v1", protocol: "openai-responses", authType: "none", enabled: true })
  const model = await upsertModel(provider.id, { name: "Unpriced", gatewayModelId: "unpriced/model", upstreamModel: "model", enabled: true })
  const key = await createApiKey("Budgeted key")
  await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1_000_000, enabled: true })
  const response = await proxyGatewayRequest(request(key.key, model.gatewayModelId))
  expect(response.status).toBe(503)
  expect(await response.json()).toMatchObject({ error: { message: expect.stringContaining("without configured pricing") } })
  expect(upstream).not.toHaveBeenCalled()
})

workspaceTest("real admission skips a denied member, allows the selected fallback, and counts its usage", async () => {
  const first = await pricedModel("expensive")
  const second = await pricedModel("cheap")
  const key = await createApiKey("Combo key")
  await upsertCombo({ combo: "coding", name: "Coding", members: [{ modelId: first.gatewayModelId }, { modelId: second.gatewayModelId }] })
  await exhaust(key.id, first)
  await setBudgetBeyondLimitsSettings({ enabled: true, modelIds: [second.gatewayModelId] })
  expect((await proxyGatewayRequest(request(key.key, "coding"))).status).toBe(200)
  expect(upstream).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body)).model).toBe("cheap")
  expect((await getBudgetRows()).find((row) => row.apiKeyId === key.id)?.spentMicros).toBe(5)
  await setBudgetBeyondLimitsSettings({ enabled: false, modelIds: [] })
  await expect(getBudgetRequestState(key.id, second.gatewayModelId, second.id)).rejects.toThrow("budget")
})

workspaceTest("allowing a combo does not allow direct member requests, and Unlimited exclusions still block it", async () => {
  const model = await pricedModel("local")
  const key = await createApiKey("Combo key")
  await upsertCombo({ combo: "coding", name: "Coding", members: [{ modelId: model.gatewayModelId }] })
  await exhaust(key.id, model)
  await setBudgetBeyondLimitsSettings({ enabled: true, modelIds: ["coding"] })
  expect((await proxyGatewayRequest(request(key.key, "coding"))).status).toBe(200)
  expect((await proxyGatewayRequest(request(key.key, model.gatewayModelId))).status).toBe(429)
  await setBudgetUnlimitedSettings({ excludedModelIds: [model.gatewayModelId] })
  await setBudgetBypassEnabled(true)
  expect((await proxyGatewayRequest(request(key.key, "coding"))).status).toBe(403)
  expect(upstream).toHaveBeenCalledTimes(1)
})

test("a recipient combo exception cannot bypass the shared owner's budget or Unlimited exclusions", async () => {
  const owner = (await listWorkspaces())[0]
  const recipient = await createWorkspace("Recipient")
  const model = await runInWorkspace(owner, () => pricedModel("shared"))
  await runInWorkspace(owner, async () => {
    await setModelShareTargets(model.id, [recipient.id])
    await exhaust(`shared-workspace:${recipient.id}`, model)
  })
  const key = await runInWorkspace(recipient, async () => {
    const [share] = await listSharedModelsForRecipient()
    await upsertCombo({ combo: "coding", name: "Coding", members: [{ modelId: share.qualifiedModelId, sharedModelId: share.id }] })
    await setBudgetBeyondLimitsSettings({ enabled: true, modelIds: ["coding"] })
    return createApiKey("Recipient key")
  })
  expect((await proxyGatewayRequest(request(key.key, "coding"))).status).toBe(429)
  expect(upstream).not.toHaveBeenCalled()
  await runInWorkspace(owner, () => setBudgetBeyondLimitsSettings({ enabled: true, modelIds: [model.gatewayModelId] }))
  expect((await proxyGatewayRequest(request(key.key, "coding"))).status).toBe(200)
  await runInWorkspace(owner, async () => {
    await setBudgetUnlimitedSettings({ excludedModelIds: [model.gatewayModelId] })
    await setBudgetBypassEnabled(true)
  })
  expect((await proxyGatewayRequest(request(key.key, "coding"))).status).toBe(403)
  expect(upstream).toHaveBeenCalledTimes(1)
})

test("conditional sharing gates real requests and lets paused combo members fall through", async () => {
  const owner = (await listWorkspaces())[0]
  const recipient = await createWorkspace("Recipient")
  const source = await runInWorkspace(owner, () => pricedModel("conditional"))
  await runInWorkspace(owner, () => setModelShareTargets(source.id, [recipient.id], [recipient.id]))
  const key = await runInWorkspace(recipient, async () => {
    const [share] = await listSharedModelsForRecipient()
    const local = await pricedModel("fallback")
    await upsertAlias({ alias: "shared-direct", name: "Shared", targetModelId: share.qualifiedModelId, sharedModelId: share.id })
    await upsertCombo({ combo: "coding", name: "Coding", members: [{ modelId: share.qualifiedModelId, sharedModelId: share.id }, { modelId: local.gatewayModelId }] })
    await setBudgetBypassEnabled(true)
    return createApiKey("Recipient key")
  })
  expect((await proxyGatewayRequest(request(key.key, "shared-direct"))).status).toBe(400)
  expect(upstream).not.toHaveBeenCalled()
  expect((await proxyGatewayRequest(request(key.key, "coding"))).status).toBe(200)
  expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body)).model).toBe("fallback")
  await runInWorkspace(owner, () => setBudgetBypassEnabled(true))
  expect((await proxyGatewayRequest(request(key.key, "coding"))).status).toBe(200)
  expect(JSON.parse(String(upstream.mock.calls[1]?.[1]?.body)).model).toBe("conditional")
  await runInWorkspace(owner, () => setBudgetUnlimitedSettings({ excludedModelIds: [source.gatewayModelId] }))
  expect((await proxyGatewayRequest(request(key.key, "shared-direct"))).status).toBe(403)
  expect(upstream).toHaveBeenCalledTimes(2)
  await runInWorkspace(owner, () => setBudgetBypassEnabled(false))
  expect((await proxyGatewayRequest(request(key.key, "shared-direct"))).status).toBe(400)
  expect(upstream).toHaveBeenCalledTimes(2)
})

test("turning owner Unlimited Mode off does not interrupt an admitted shared stream", async () => {
  const owner = (await listWorkspaces())[0]
  const recipient = await createWorkspace("Recipient")
  const source = await runInWorkspace(owner, () => pricedModel("stream-shared"))
  await runInWorkspace(owner, async () => {
    await setModelShareTargets(source.id, [recipient.id], [recipient.id])
    await setBudgetBypassEnabled(true)
  })
  const key = await runInWorkspace(recipient, async () => {
    const [share] = await listSharedModelsForRecipient()
    await upsertAlias({ alias: "shared-stream", name: "Shared", targetModelId: share.qualifiedModelId, sharedModelId: share.id })
    return createApiKey("Recipient key")
  })
  let controller!: ReadableStreamDefaultController<Uint8Array>
  upstream.mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value } }), { headers: { "content-type": "text/event-stream" } }))
  const response = await proxyGatewayRequest(new Request("http://localhost/v1/responses", { method: "POST", headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json" }, body: JSON.stringify({ model: "shared-stream", input: "Hello", stream: true }) }))
  expect(response.status).toBe(200)
  await runInWorkspace(owner, () => setBudgetBypassEnabled(false))
  controller.enqueue(new TextEncoder().encode('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":2,"output_tokens":1}}}\n\n'))
  controller.close()
  expect(await response.text()).toContain("response.completed")
  expect((await proxyGatewayRequest(request(key.key, "shared-stream"))).status).toBe(400)
  expect(upstream).toHaveBeenCalledTimes(1)
})

const logQuery = () => ({ from: "2020-01-01T00:00:00.000Z", to: new Date(Date.now() + 60_000).toISOString(), status: "all" as const, model: "", key: "" })

for (const stream of [false, true]) {
  workspaceTest(`settles converted Chat requests at Anthropic standard rates (stream=${stream})`, async () => {
    const provider = await upsertProvider({ name: "Anthropic", prefix: "anthropic", baseUrl: "https://anthropic.test", protocol: "anthropic-messages", authType: "none", enabled: true })
    const model = await upsertModel(provider.id, { name: "Claude", gatewayModelId: "anthropic/claude", upstreamModel: "claude", enabled: true })
    const version = await saveModelPricingVersion({ modelId: model.id, rates: { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] })
    const key = await createApiKey("Chat key")
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1000, enabled: true })
    const message = { id: "msg_1", type: "message", role: "assistant", model: "claude", content: [], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1, speed: "standard" } }
    upstream.mockImplementation(async () => {
      if (!stream) return Response.json(message)
      const events = [
        { type: "message_start", message: { ...message, stop_reason: null, usage: { input_tokens: 2, output_tokens: 0 } } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1, speed: "standard" } },
        { type: "message_stop" },
      ]
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
    })
    const response = await proxyGatewayRequest(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: model.gatewayModelId, messages: [{ role: "user", content: "Hello" }], max_tokens: 16, service_tier: "priority", stream }),
    }))
    expect(response.status).toBe(200)
    await response.text()
    await drainBackgroundTasks()
    const forwarded = JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))
    expect(forwarded).not.toHaveProperty("service_tier")
    expect(forwarded).not.toHaveProperty("speed")
    const metadata = { protocolConverted: true, requestedServiceTier: "priority", sentServiceTier: "auto", effectiveServiceTier: "default", costMicros: 3 }
    const { events } = await listRequestLogs(logQuery())
    expect(events).toMatchObject([metadata])
    expect((await getBudgetRows()).find(row => row.apiKeyId === key.id)?.spentMicros).toBe(3)

    await repriceExactUsageEvent({ eventId: events[0]!.id, modelId: model.id, versionId: version.id })
    expect((await listRequestLogs(logQuery())).events).toMatchObject([{ ...metadata, pricingVersionId: version.id }])
    expect((await getBudgetRows()).find(row => row.apiKeyId === key.id)?.spentMicros).toBe(3)
  })
}

workspaceTest("no-auth streaming accounting follows byte progress and settles after five minutes", async () => {
  const model = await pricedModel("progress")
  const key = await createApiKey("Stream key")
  await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1000, enabled: true })
  let controller!: ReadableStreamDefaultController<Uint8Array>
  upstream.mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value } }), { headers: { "content-type": "text/event-stream" } }))
  let now = Date.now()
  const clock = spyOn(Date, "now").mockImplementation(() => now)
  try {
    const response = await proxyGatewayRequest(new Request("http://localhost/v1/responses", { method: "POST", headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json" }, body: JSON.stringify({ model: model.gatewayModelId, input: "Hello", stream: true }) }))
    const parts = [": first\n\n", ": second\n\n", 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":2,"output_tokens":1}}}\n\n']
    const client = response.text()
    for (const part of parts) {
      now += 200_000
      controller.enqueue(new TextEncoder().encode(part))
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    controller.close()
    expect(await client).toBe(parts.join(""))
    await drainBackgroundTasks()
    expect(activeGatewayExecutions()).toBe(0)
    expect((await getBudgetRows()).find(row => row.apiKeyId === key.id)?.spentMicros).toBe(3)
    const events = (await listRequestLogs(logQuery())).events
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ status: 200, inputTokens: 2, outputTokens: 1, costMicros: 3 })
  } finally { clock.mockRestore() }
})

workspaceTest("stalled accounting settles while its client tee remains open", async () => {
  const model = await pricedModel("stall")
  const key = await createApiKey("Stalled stream key")
  await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1000, enabled: true })
  let controller!: ReadableStreamDefaultController<Uint8Array>
  upstream.mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value } }), { headers: { "content-type": "text/event-stream" } }))
  let now = Date.now()
  const clock = spyOn(Date, "now").mockImplementation(() => now)
  try {
    const response = await proxyGatewayRequest(new Request("http://localhost/v1/responses", { method: "POST", headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json" }, body: JSON.stringify({ model: model.gatewayModelId, input: "Hello", stream: true }) }))
    const client = response.text()
    now += 300_001
    controller.enqueue(new Uint8Array())
    const settled = await Promise.race([drainBackgroundTasks().then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), 1000))])
    expect(settled).toBe(true)
    expect(activeGatewayExecutions()).toBe(0)
    const events = (await listRequestLogs(logQuery())).events
    expect(events).toHaveLength(1)
    expect(events[0]?.status).toBe(502)
    const remaining = ": still open\n\n"
    controller.enqueue(new TextEncoder().encode(remaining))
    controller.close()
    expect(await client).toBe(remaining)
  } finally { clock.mockRestore() }
})

workspaceTest("alias routing records the actual model and names before later configuration changes", async () => {
  const target = await pricedModel("astra")
  const alias = await upsertAlias({ alias: "A", name: "Clever", targetModelId: target.gatewayModelId })
  const key = await createApiKey("Alias key")
  expect((await proxyGatewayRequest(request(key.key, alias.alias))).status).toBe(200)
  await upsertAlias({ ...alias, originalId: alias.id, name: "Renamed alias" })
  await upsertModel(target.providerId, { ...target, originalId: target.id, name: "Renamed model" })
  const page = await listRequestLogs(logQuery())
  expect(page.events).toHaveLength(1)
  expect(page.events[0]).toMatchObject({ requestedModel: alias.alias, routing: { modelId: "astra/model", modelName: "astra", routeName: "Clever" } })
})

test("consumer fallback remains grouped while shared owner sees only its execution and unchanged cost", async () => {
  const owner = (await listWorkspaces())[0]!
  const consumer = await createWorkspace("HT Non SHI")
  const sharedTarget = await runInWorkspace(owner, () => pricedModel("owner-luna"))
  await runInWorkspace(owner, () => setModelShareTargets(sharedTarget.id, [consumer.id]))
  const key = await runInWorkspace(consumer, async () => {
    const local = await pricedModel("local-luna")
    const [share] = await listSharedModelsForRecipient()
    await upsertCombo({ combo: "gpt-6-luna", name: "Clever", members: [{ modelId: local.gatewayModelId }, { modelId: share!.qualifiedModelId, sharedModelId: share!.id }] })
    return createApiKey("Consumer key")
  })
  upstream.mockImplementationOnce(async () => Response.json({ error: { type: "rate_limit_error", message: "Rate limit exceeded." } }, { status: 429, headers: { "retry-after": "1" } }))
  expect((await proxyGatewayRequest(request(key.key, "gpt-6-luna"))).status).toBe(200)
  expect(upstream).toHaveBeenCalledTimes(2)
  const consumerLogs = await runInWorkspace(consumer, () => listRequestLogs(logQuery()))
  expect(consumerLogs.events).toHaveLength(2)
  expect(groupRequestLogEvents(consumerLogs.events)).toHaveLength(1)
  expect(consumerLogs.events[1]).toMatchObject({ attemptIndex: 1, requestedModel: "gpt-6-luna", costMicros: 0, routing: { modelId: sharedTarget.gatewayModelId, modelName: "owner-luna", routeName: "Clever" }, sharedUsage: { role: "consumer" } })
  const ownerLogs = await runInWorkspace(owner, () => listRequestLogs(logQuery()))
  expect(ownerLogs.events).toHaveLength(1)
  expect(ownerLogs.events[0]).toMatchObject({ requestId: consumerLogs.events[1]!.requestId, attemptIndex: 1, status: 200, costMicros: 3, totalTokens: 3, sharedUsage: { role: "owner", peerWorkspaceName: "HT Non SHI" } })
  expect(ownerLogs.events[0]?.pricingModelId).toBe(sharedTarget.id)
  expect(ownerLogs.events[0]?.pricingVersionId).toBeDefined()
  expect(consumerLogs.events[1]?.pricingModelId).toBeUndefined()
  expect(consumerLogs.events[1]?.pricingVersionId).toBeUndefined()
  expect(await runInWorkspace(owner, () => listRequestLogs({ ...logQuery(), status: "recovered" }))).toMatchObject({ events: [] })
  expect((await runInWorkspace(consumer, () => listRequestLogs({ ...logQuery(), status: "recovered" }))).events).toHaveLength(2)
})

workspaceTest("a provider 503 falls back and records the recovered request", async () => {
  const first = await pricedModel("temporarily-unavailable")
  const second = await pricedModel("must-not-run")
  const key = await createApiKey("Consumer key")
  await upsertCombo({ combo: "no-retry", name: "No retry", members: [{ modelId: first.gatewayModelId }, { modelId: second.gatewayModelId }] })
  upstream.mockImplementationOnce(async () => Response.json({ error: { message: "Temporarily unavailable" } }, { status: 503 }))

  const response = await proxyGatewayRequest(request(key.key, "no-retry"))

  expect(response.status).toBe(200)
  expect(upstream).toHaveBeenCalledTimes(2)
  const events = await listRequestLogs(logQuery())
  expect(events.events).toHaveLength(2)
  expect(events.events[0]).toMatchObject({ gatewayModelId: first.gatewayModelId, attemptIndex: 0, requestFinal: false, status: 503 })
  expect(events.events[1]).toMatchObject({ gatewayModelId: second.gatewayModelId, attemptIndex: 1, requestFinal: true, status: 200 })
})
