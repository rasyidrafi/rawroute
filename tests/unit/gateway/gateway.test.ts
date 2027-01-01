import { afterEach, beforeEach, expect, test, mock, spyOn } from "bun:test"
import type { Provider, ProviderApiKey } from "../../../packages/gateway-ai/src/contracts/domain"
import type { ResolvedGatewayModel } from "../../../packages/gateway-ai/src/server/gateway/model-resolution"

const fetchTarget: { fetch: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch> } = globalThis
const actualStore = await import("../../../packages/gateway-ai/src/server/store")

const mocks = {
  authenticateProxyKey: mock(),
  getBudgetRequestState: mock(),
  getBudgetWindow: mock(),
  assertUnlimitedModelsAllowed: mock(),
  reserveBudgetAdmission: mock(),
  releaseBudgetReservation: mock(),
  createGatewayUsageEvent: mock(),
  recordUsageEvent: mock(),
  listAliases: mock(),
  listCombos: mock(),
  listModels: mock(),
  listProviders: mock(),
  listProviderApiKeys: mock(),
  recordLog: mock(),
}

mock.module("../../../packages/gateway-ai/src/server/auth", () => ({ authenticateProxyKey: mocks.authenticateProxyKey }))
mock.module("../../../packages/gateway-ai/src/server/analytics", () => ({
  assertUnlimitedModelsAllowed: mocks.assertUnlimitedModelsAllowed,
  assertUnmeteredGatewayRequestAllowed: mock(),
  BudgetDeniedError: class BudgetDeniedError extends Error {
    status = 429
    retryAfterSeconds: number
    constructor(message: string, retryAfterSeconds: number) { super(message); this.retryAfterSeconds = retryAfterSeconds }
  },
  BudgetPricingUnavailableError: class BudgetPricingUnavailableError extends Error {
    status = 503
  },
  BudgetModelExcludedError: class BudgetModelExcludedError extends Error {
    status = 403
    code = "model_excluded_in_unlimited_mode"
  },
  createGatewayUsageEvent: mocks.createGatewayUsageEvent,
  getBudgetRequestState: mocks.getBudgetRequestState,
  getBudgetWindow: mocks.getBudgetWindow,
  recordUsageEvent: mocks.recordUsageEvent,
  releaseBudgetReservation: mocks.releaseBudgetReservation,
  reserveBudgetAdmission: mocks.reserveBudgetAdmission,
}))
mock.module("../../../packages/gateway-ai/src/server/logging", () => ({ recordLog: mocks.recordLog }))
mock.module("../../../packages/gateway-ai/src/server/codex/model-refresh", () => ({ scheduleCodexModelRefresh: mock() }))
mock.module("../../../packages/gateway-ai/src/server/store", () => ({
  ...actualStore,
  isMemoryBackend: () => true,
  listAliases: mocks.listAliases,
  listCombos: mocks.listCombos,
  listModels: mocks.listModels,
  listProviders: async () => (await mocks.listProviders()).map((provider: Record<string, unknown>) => ({
    id: "p", name: "Provider", prefix: "provider", baseUrl: "https://provider.test/v1", protocol: "openai-chat", authType: "none", headers: {}, enabled: true,
    ...provider,
    ...(provider.prefix === "codex" ? { prefix: "test-codex" } : {}),
  })),
  listProviderApiKeys: mocks.listProviderApiKeys,
  withProviderCredentialRoutingSnapshot: async (
    providerId: string,
    callback: (snapshot: { provider?: Provider; apiKeys: ProviderApiKey[] }) => unknown,
  ) => {
    const providers = (await mocks.listProviders()).map((provider: Record<string, unknown>) => ({
      id: "p", name: "Provider", prefix: "provider", baseUrl: "https://provider.test/v1", protocol: "openai-chat", authType: "none", headers: {}, enabled: true,
      ...provider,
      ...(provider.prefix === "codex" ? { prefix: "test-codex" } : {}),
    })) as Provider[]
    const apiKeys = await mocks.listProviderApiKeys(providerId) as ProviderApiKey[] | undefined
    return callback({ provider: providers.find((provider) => provider.id === providerId), apiKeys: apiKeys || [] })
  },
}))
mock.module("../../../packages/platform/src/server/workspace-context", () => ({
  currentWorkspaceId: () => "default",
  workspaceContext: () => ({ id: "default", storageMode: "scoped" }),
  runInWorkspace: (_workspace: unknown, callback: () => unknown) => callback(),
}))
mock.module("../../../packages/platform/src/server/runtime", () => ({
  getWorkspace: async (id: string) => ({ id, status: "active", storageMode: "scoped" }),
  listWorkspaces: async () => [],
}))

const { BudgetDeniedError, BudgetModelExcludedError } = await import("../../../packages/gateway-ai/src/server/analytics")
const { collectStreamUsage, isTerminalStreamEvent, normalizeRoutingFailure, proxyGatewayRequest, setGatewayRetryOptionsForTests, sharedUsageEventCopies, testComboMemberPolicy } = await import("../../../packages/gateway-ai/src/server/gateway/gateway")
const { drainBackgroundTasks } = await import("../../../packages/platform/src/server/background-tasks")
const { resolveGatewayModel } = await import("../../../packages/gateway-ai/src/server/gateway/model-resolution")
const { prepareProviderRequest } = await import("../../../packages/gateway-ai/src/server/gateway/transport")
const { RetryTraffic } = await import("../../../packages/gateway-ai/src/server/gateway/retry-traffic")

test("successful request completion log reports only fresh work for a first-attempt response", async () => {
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "codex/gpt-5", input: "hello" }),
  }))
  await response.text()

  expect(response.status).toBe(200)
  expect(mocks.recordLog).toHaveBeenCalledWith("gateway.request.completed", expect.objectContaining({ status: 200, attempt: 1 }))
})

test("confirmed unavailable Codex models and their aliases cannot reach inference", async () => {
  mocks.listModels.mockResolvedValue([{ id: "removed", providerId: "codex", gatewayModelId: "codex/gpt-5.5", upstreamModel: "gpt-5.5", name: "Retired", enabled: true, source: "discovered", discovery: { stale: true, accountIds: [] } }])
  mocks.listAliases.mockResolvedValue([{ alias: "saved-alias", targetModelId: "removed" }])
  await expect(resolveGatewayModel("codex/gpt-5.5")).rejects.toMatchObject({ code: "model_not_found" })
  await expect(resolveGatewayModel("saved-alias")).rejects.toMatchObject({ code: "model_not_found" })
  expect(fetchTarget.fetch).not.toHaveBeenCalled()
})

beforeEach(() => {
  let now = 0
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async ms => { now += ms } })
  mock.clearAllMocks()
  mocks.authenticateProxyKey.mockResolvedValue({
    workspace: { id: "default", storageMode: "scoped" },
    apiKey: { id: "gateway-key", name: "Gateway" },
  })
  mocks.getBudgetRequestState.mockResolvedValue({ admission: undefined, usageContext: undefined })
  mocks.getBudgetWindow.mockResolvedValue({ bypassLimits: false })
  mocks.assertUnlimitedModelsAllowed.mockResolvedValue(undefined)
  mocks.reserveBudgetAdmission.mockResolvedValue(undefined)
  mocks.releaseBudgetReservation.mockResolvedValue(undefined)
  mocks.createGatewayUsageEvent.mockResolvedValue({ id: "usage-event" })
  mocks.recordUsageEvent.mockResolvedValue(undefined)
  mocks.listAliases.mockResolvedValue([])
  mocks.listCombos.mockResolvedValue([])
  mocks.listModels.mockResolvedValue([{
    id: "codex-model",
    providerId: "codex",
    gatewayModelId: "codex/gpt-5",
    name: "Codex",
    upstreamModel: "gpt-5",
    source: "builtin",
    enabled: true,
    createdAt: new Date().toISOString(),
  }])
  mocks.listProviders.mockResolvedValue([{ id: "codex", name: "Codex", prefix: "provider", baseUrl: "https://provider.test/v1", protocol: "openai-responses", authType: "none", headers: {}, supportPromptCacheKey: true, enabled: true }])
  mocks.listProviderApiKeys.mockResolvedValue([])
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => Response.json({ id: "response-1" })))
})

afterEach(async () => {
  setGatewayRetryOptionsForTests()
  await drainBackgroundTasks()
  mock.restore()
})

test("OpenAI-compatible providers forward stable scoped cache keys through normalization and combo fallback", async () => {
  mocks.listProviders.mockResolvedValue(["a", "b"].map(id => ({ id: `p-${id}`, name: `Provider ${id}`, prefix: `p-${id}`, baseUrl: `https://provider-${id}.test/v1`, protocol: "openai-responses", authType: "none", headers: {}, supportPromptCacheKey: true, enabled: true })))
  mocks.listModels.mockResolvedValue(["a", "b"].map(id => ({ id, providerId: `p-${id}`, gatewayModelId: `p-${id}/${id}`, upstreamModel: id, name: id, enabled: true })))
  mocks.listCombos.mockResolvedValue([{ id: "combo", combo: "coding", name: "Coding", members: [{ modelId: "p-a/a" }, { modelId: "p-b/b" }] }])
  const sent: Record<string, unknown>[] = []
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    sent.push(body)
    return body.model === "a" ? Response.json({ error: { type: "rate_limit_error", message: "Rate limit exceeded." } }, { status: 429 }) : Response.json({ id: "ok" })
  }))
  for (const input of ["first", "first and second"]) {
    const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", { method: "POST", headers: { authorization: "Bearer secret", "x-session-id": "conversation" }, body: JSON.stringify({ model: "coding", input, max_tokens: 10 }) }))
    expect(response.status).toBe(200)
  }
  expect(sent).toHaveLength(3)
  expect(sent.map(body => body.model)).toEqual(["a", "b", "b"])
  expect(sent[0]?.prompt_cache_key).toMatch(/^[a-f0-9]{64}$/)
  expect(new Set(sent.map(body => body.prompt_cache_key)).size).toBe(1)
  expect(sent[2]).toMatchObject({ input: "first and second", max_output_tokens: 10 })
})

test("Responses providers honor the cache setting and preserve client keys in the sent body", async () => {
  const sent: Record<string, unknown>[] = []
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return Response.json({ id: "ok" }) }))
  mocks.listModels.mockResolvedValue([{ id: "m", providerId: "p", gatewayModelId: "p/model", upstreamModel: "model", name: "Model", enabled: true }])
  for (const enabled of [false, true]) {
    mocks.listProviders.mockResolvedValue([{ id: "p", prefix: "p", name: "Provider", baseUrl: "https://provider.test", protocol: "openai-responses", authType: "none", supportPromptCacheKey: enabled, enabled: true }])
    await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", { method: "POST", headers: { authorization: "Bearer secret", "x-session-id": "conversation" }, body: JSON.stringify({ model: "p/model", messages: [{ role: "user", content: "hello" }] }) }))
  }
  expect(sent[0]).not.toHaveProperty("prompt_cache_key")
  expect(sent[1]?.prompt_cache_key).toMatch(/^[a-f0-9]{64}$/)
  expect(sent[1]).toMatchObject({ input: [{ role: "user", content: "hello" }] })
  expect(sent[1]).not.toHaveProperty("messages")
  await proxyGatewayRequest(new Request("http://gateway/v1/responses", { method: "POST", headers: { authorization: "Bearer secret", "x-session-id": "conversation" }, body: JSON.stringify({ model: "p/model", input: "hello", prompt_cache_key: "client-owned" }) }))
  expect(sent[2]?.prompt_cache_key).toBe("client-owned")
})

test("Responses providers can strip Pi compaction cache options without removing cache keys", async () => {
  const sent: Record<string, unknown>[] = []
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return Response.json({ id: "ok" }) }))
  mocks.listModels.mockResolvedValue([{ id: "m", providerId: "p", gatewayModelId: "p/model", upstreamModel: "model", name: "Model", enabled: true }])
  for (const stripPromptCacheOptions of [undefined, true]) {
    mocks.listProviders.mockResolvedValue([{ id: "p", prefix: "p", name: "Provider", baseUrl: "https://provider.test", protocol: "openai-responses", authType: "none", stripPromptCacheOptions, enabled: true }])
    await proxyGatewayRequest(new Request("http://gateway/v1/responses", { method: "POST", headers: { authorization: "Bearer secret" }, body: JSON.stringify({ model: "p/model", input: "summarize", prompt_cache_options: { mode: "explicit" }, prompt_cache_key: "client-owned" }) }))
  }
  expect(sent[0]?.prompt_cache_options).toEqual({ mode: "explicit" })
  expect(sent[1]).not.toHaveProperty("prompt_cache_options")
  expect(sent[1]?.prompt_cache_key).toBe("client-owned")
})

test("advertises and routes a discovered model unknown to the bundled catalog", async () => {
  mocks.listModels.mockResolvedValue([{ id: "discovered", providerId: "codex", gatewayModelId: "codex/future-model", upstreamModel: "future-model", name: "Future", source: "discovered", enabled: true, createdAt: new Date().toISOString() }])
  const catalog = await proxyGatewayRequest(new Request("http://gateway/v1/models", { headers: { authorization: "Bearer gateway-secret" } }))
  expect((await catalog.json()).data).toEqual(expect.arrayContaining([expect.objectContaining({ id: "codex/future-model" })]))
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", { method: "POST", headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" }, body: JSON.stringify({ model: "codex/future-model", input: "Hello" }) }))
  expect(response.status).toBe(200)
  const calls = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls
  expect(calls.some((call) => call[1]?.body && JSON.parse(String(call[1].body)).model === "future-model")).toBe(true)
  const usageInput = mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]
  expect(usageInput?.authenticatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  expect(Date.parse(usageInput!.authenticatedAt!)).toBeLessThanOrEqual(Date.parse(usageInput!.startedAt))
})

test("fallback attempts retain client tier, account for each sent override and collect actual served tier", async () => {
  mocks.listProviders.mockResolvedValue(["a", "b"].map(id => ({ id: `p-${id}`, name: `Provider ${id}`, prefix: `p-${id}`, baseUrl: `https://${id}.example.com`, protocol: "openai-responses", authType: "none", headers: {}, enabled: true })))
  mocks.listModels.mockResolvedValue(["a", "b"].map(id => ({ id, providerId: `p-${id}`, gatewayModelId: `p-${id}/${id}`, name: id, upstreamModel: id, enabled: true })))
  mocks.listCombos.mockResolvedValue([{ id: "c", combo: "combo", name: "Combo", members: [{ modelId: "p-a/a", customPayload: { service_tier: "priority" } }, { modelId: "p-b/b", customPayload: { service_tier: "ultrafast" } }] }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => JSON.parse(String(init?.body)).model === "a"
    ? Response.json({ error: { type: "rate_limit_error", message: "Rate limit exceeded." } }, { status: 429 })
    : Response.json({ service_tier: "default", usage: { input_tokens: 10, output_tokens: 1 } })))
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", { method: "POST", headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" }, body: JSON.stringify({ model: "combo", input: "hello", service_tier: "flex" }) }))
  expect(response.status).toBe(200)
  const attempts = mocks.createGatewayUsageEvent.mock.calls.map(call => call[0])
  expect(attempts).toHaveLength(2)
  expect(attempts[0]).toMatchObject({ requestedServiceTier: "flex", sentServiceTier: "priority", attemptIndex: 0 })
  expect(attempts[1]).toMatchObject({ requestedServiceTier: "flex", sentServiceTier: "ultrafast", attemptIndex: 1, metrics: { effectiveServiceTier: "default" } })
  expect(mocks.getBudgetRequestState.mock.calls.map(call => call[3].service_tier)).toEqual(["priority", "ultrafast"])
})

test("combo Fast override follows each member protocol and drives tier accounting", async () => {
  const sent: Array<{ protocol: string; body: Record<string, unknown> }> = []
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    const protocol = String(url).includes("anthropic") ? "anthropic-messages" : "openai-responses"
    sent.push({ protocol, body })
    return protocol === "anthropic-messages"
      ? Response.json({ id: "message", type: "message", model: "b", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1, speed: "fast" } })
      : Response.json({ id: "resp", object: "response", status: "completed", model: "a", output: [], usage: { input_tokens: 1, output_tokens: 1, service_tier: "priority" } })
  }))
  for (const [providerProtocol, modelId, body] of [
    ["openai-responses", "p/a", { model: "combo", input: "hello", store: false, service_tier: "flex" }],
    ["anthropic-messages", "p/b", { model: "combo", input: "hello", store: false, service_tier: "flex" }],
  ] as const) {
    mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: providerProtocol === "anthropic-messages" ? "https://api.anthropic.com" : "https://api.example.com/v1", protocol: providerProtocol, authType: "none", headers: {}, enabled: true }])
    mocks.listModels.mockResolvedValue([{ id: modelId.slice(2), providerId: "p", gatewayModelId: modelId, name: modelId, upstreamModel: modelId.slice(2), enabled: true }])
    mocks.listCombos.mockResolvedValue([{ id: "c", combo: "combo", name: "Combo", members: [{ modelId, serviceTier: "fast" }] }])
    const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", { method: "POST", headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" }, body: JSON.stringify(body) }))
    expect(response.status).toBe(200)
    await response.text()
  }
  expect(sent.map(entry => entry.body)).toEqual([
    expect.objectContaining({ model: "a", store: false, service_tier: "priority" }),
    expect.objectContaining({ model: "b", speed: "fast", messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] }),
  ])
  expect(sent[1]?.body).not.toHaveProperty("service_tier")
  expect(mocks.getBudgetRequestState.mock.calls.map(call => call[3])).toMatchObject([
    expect.objectContaining({ service_tier: "priority" }),
    expect.objectContaining({ speed: "fast" }),
  ])
  expect(mocks.createGatewayUsageEvent.mock.calls.map(call => call[0])).toEqual(expect.arrayContaining([
    expect.objectContaining({ requestedServiceTier: "fast", sentServiceTier: "fast" }),
  ]))
})

for (const [protocol, path, reported, expected] of [
  ["openai-responses", "/v1/responses", { service_tier: "fast" }, "priority"],
  ["openai-responses", "/v1/responses", { service_tier: "ultrafast" }, "ultrafast"],
  ["anthropic-messages", "/v1/messages", { usage: { speed: "fast", input_tokens: 10, output_tokens: 1 } }, "fast"],
] as const) {
  test(`automatically records ${expected} from ${protocol} without model tier settings`, async () => {
    mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://api.example.com", protocol, authType: "none", headers: {}, enabled: true }])
    mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true }])
    spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => Response.json({ usage: { input_tokens: 10, output_tokens: 1 }, ...reported })))
    const response = await proxyGatewayRequest(new Request(`http://gateway${path}`, { method: "POST", headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" }, body: JSON.stringify({ model: "p/a", input: "hello", messages: [{ role: "user", content: "hello" }], max_tokens: 10 }) }))
    expect(response.status).toBe(200)
    await response.text()
    await drainBackgroundTasks()
    expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).toMatchObject({ requestedServiceTier: undefined, metrics: { effectiveServiceTier: expected, input: 10, output: 1 } })
  })
}

test("tests combo member policies with a streaming probe", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://api.example.com", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true }])
  mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() }])
  mocks.listProviderApiKeys.mockResolvedValue([{ id: "key", providerId: "p", name: "Key", key: "secret", enabled: true, createdAt: new Date().toISOString() }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })))

  const result = await testComboMemberPolicy({ modelId: "p/a", reasoning: { mode: "inherit" }, customPayload: { diffusing: true } })

  expect(result.status).toBe("verified")
  const forwarded = JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]?.[1]?.body))
  expect(forwarded).toMatchObject({ model: "a", input: [{ role: "user", content: "Reply with OK." }], diffusing: true, stream: true })
})

test("combo member probe uses the provider-default reasoning policy", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://api.example.com", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true, reasoningSummaries: true }])
  mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() }])
  mocks.listProviderApiKeys.mockResolvedValue([{ id: "key", providerId: "p", name: "Key", key: "secret", enabled: true, createdAt: new Date().toISOString() }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })))

  const result = await testComboMemberPolicy({ modelId: "p/a", reasoning: { mode: "provider-default" }, serviceTier: "fast" })

  expect(result.status).toBe("verified")
  const forwarded = JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]?.[1]?.body)) as Record<string, unknown>
  expect(forwarded.reasoning).toEqual({summary:"auto"})
  expect(forwarded.service_tier).toBe("priority")
})

test("combo probe forwards custom reasoning efforts", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://api.example.com", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true }])
  mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true }])
  mocks.listProviderApiKeys.mockResolvedValue([{ id: "key", providerId: "p", name: "Key", key: "secret", enabled: true }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })))
  const result = await testComboMemberPolicy({ modelId: "p/a", reasoning: { mode: "override", effort: "custom" } })
  expect(result.status).toBe("verified")
  const forwarded = JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]?.[1]?.body))
  expect(forwarded.reasoning.effort).toBe("custom")
})

test("model override forces its configured effort even when the client specifies another", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://api.example.com", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true }])
  mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true, requestDefaults: { reasoning: { mode: "override", effort: "custom" } } }])
  mocks.listProviderApiKeys.mockResolvedValue([{ id: "key", providerId: "p", name: "Key", key: "secret", enabled: true }])
  for (const [reasoning, expected] of [[undefined, "custom"], [{ effort: "low" }, "custom"]] as const) {
    const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", { method: "POST", headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" }, body: JSON.stringify({ model: "p/a", input: "hello", ...(reasoning ? { reasoning } : {}) }) }))
    await response.text()
    const forwarded = JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls.at(-1)?.[1]?.body))
    expect(forwarded.reasoning.effort).toBe(expected)
  }
})

test("records structured request and completion events", async () => {
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({
      model: "codex/gpt-5",
      input: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }],
      tools: [{ type: "function", name: "first" }, { type: "function", name: "second" }],
      reasoning: { effort: "low" },
    }),
  }))
  await response.text()

  const events = mocks.recordLog.mock.calls.map((call) => call[0])
  expect(mocks.recordLog).toHaveBeenCalledWith("gateway.request.started", expect.objectContaining({ model: "codex/gpt-5", protocol: "openai-responses", reasoningEffort: "low", messageCount: 2, toolCount: 2, apiKeyId: "gateway-key" }))
  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).toMatchObject({ reasoningEffort: "low", toolCount: 2 })
  expect(events).toContain("gateway.request.completed")
})

test("request metadata is retained on upstream fetch failures", async () => {
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => { throw new Error("upstream unavailable") }))
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "codex/gpt-5", input: "hello", reasoning: { effort: "medium" }, tools: [] }),
  }))

  expect(response.status).toBe(502)
  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).toMatchObject({ reasoningEffort: "medium", toolCount: 0 })
})

test("keeps absent tool metadata distinct from an explicitly empty tool list", async () => {
  const request = (body: Record<string, unknown>) => new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "codex/gpt-5", input: "Hello", ...body }),
  })

  const absentResponse = await proxyGatewayRequest(request({}))
  await absentResponse.text()
  const absentStarted = mocks.recordLog.mock.calls.find((call) => call[0] === "gateway.request.started")
  expect(absentStarted?.[1]).not.toHaveProperty("toolCount")
  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).not.toHaveProperty("toolCount")

  const emptyResponse = await proxyGatewayRequest(request({ tools: [] }))
  await emptyResponse.text()
  const emptyStarted = mocks.recordLog.mock.calls.filter((call) => call[0] === "gateway.request.started").at(-1)
  expect(emptyStarted?.[1]).toMatchObject({ toolCount: 0 })
  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).toMatchObject({ toolCount: 0 })

  const nestedResponse = await proxyGatewayRequest(request({ extra_body: { tools: [{}, {}] } }))
  await nestedResponse.text()
  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).toMatchObject({ toolCount: 2 })

  const directResponse = await proxyGatewayRequest(request({ tools: [{}], extra_body: { tools: [{}, {}] } }))
  await directResponse.text()
  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).toMatchObject({ toolCount: 1 })

  const unsafeResponse = await proxyGatewayRequest(request({ reasoning_effort: "secret=hidden-value" }))
  await unsafeResponse.text()
  const unsafeStarted = mocks.recordLog.mock.calls.filter((call) => call[0] === "gateway.request.started").at(-1)
  expect(unsafeStarted?.[1]).not.toHaveProperty("reasoningEffort")
  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).not.toHaveProperty("reasoningEffort")

  const ordinaryResponse = await proxyGatewayRequest(request({ reasoning_effort: "customer-private-value" }))
  await ordinaryResponse.text()
  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).not.toHaveProperty("reasoningEffort")

  const conflictingResponse = await proxyGatewayRequest(request({ reasoning: { effort: "high" }, reasoning_effort: "low" }))
  await conflictingResponse.text()
  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).not.toHaveProperty("reasoningEffort")
})

test("shared event copies preserve validated reasoning and declared-tool metadata", () => {
  const event = {
    id: "shared-metadata",
    gatewayKeyId: "key",
    gatewayModelId: "provider/model",
    protocol: "openai-chat" as const,
    startedAt: "2026-10-15T12:00:00.000Z",
    completedAt: "2026-10-15T12:00:01.000Z",
    status: 200,
    durationMs: 1,
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 2,
    costMicros: 10,
    pricingConfidence: "exact" as const,
    usageAvailable: true,
    reasoningEffort: "high" as const,
    toolCount: 0,
  }
  const shared = {
    id: "share",
    ownerWorkspaceId: "owner",
    ownerWorkspaceName: "Owner",
    consumerWorkspaceId: "consumer",
    consumerWorkspaceName: "Consumer",
    sourceGatewayModelId: "provider/model",
    sourceModelId: "model-id",
  }

  const copies = sharedUsageEventCopies(event, shared)
  expect(copies.consumerEvent).toMatchObject({ reasoningEffort: "high", toolCount: 0, sharedUsage: { role: "consumer" } })
  expect(copies.ownerEvent).toMatchObject({ reasoningEffort: "high", toolCount: 0, sharedUsage: { role: "owner" } })
})

test("logs invalid gateway authentication failures", async () => {
  mocks.authenticateProxyKey.mockResolvedValue(undefined)

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer invalid", "content-type": "application/json" },
    body: JSON.stringify({ model: "codex/gpt-5", input: "hello" }),
  }))

  expect(response.status).toBe(401)
  expect(mocks.recordLog).toHaveBeenCalledWith("gateway.authentication.rejected", { protocol: "openai-responses" }, { level: "warn" })
})

test("returns 429 when budget reservation is denied", async () => {
  mocks.reserveBudgetAdmission.mockRejectedValue(new BudgetDeniedError("Weekly budget exceeded.", 1))

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "codex/gpt-5", input: "hello" }),
  }))

  expect(response.status).toBe(429)
  expect(response.headers.get("retry-after")).toBe("1")
  expect(response.headers.get("x-should-retry")).toBe("false")
  await expect(response.json()).resolves.toEqual({ error: { message: "Weekly budget exceeded." } })
  expect(mocks.recordLog).toHaveBeenCalledWith("gateway.budget.admission.denied", {
    apiKeyId: "gateway-key",
    status: 429,
    retryAfter: 1,
  }, { level: "warn" })
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test("tries combo members in order after an upstream failure", async () => {
  mocks.listProviders.mockResolvedValue([
    { id: "p-a", name: "Provider A", prefix: "p-a", baseUrl: "https://provider-a.test/v1", protocol: "openai-chat", authType: "none", enabled: true },
    { id: "p-b", name: "Provider B", prefix: "p-b", baseUrl: "https://provider-b.test/v1", protocol: "openai-chat", authType: "none", enabled: true },
  ])
  mocks.listModels.mockResolvedValue([
    { id: "a", providerId: "p-a", gatewayModelId: "p-a/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() },
    { id: "b", providerId: "p-b", gatewayModelId: "p-b/b", name: "B", upstreamModel: "b", enabled: true, createdAt: new Date().toISOString() },
  ])
  mocks.listCombos.mockResolvedValue([{ id: "combo-1", combo: "coding-fallback", name: "Coding fallback", members: ["p-a/a", "p-b/b"].map(modelId => ({ modelId, reasoning: { mode: "inherit" as const } })), createdAt: new Date().toISOString() }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock()
    .mockResolvedValueOnce(Response.json({ error: { message: "rate limited" } }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ id: "response-from-b" })))

  const request = new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "coding-fallback", messages: [{ role: "user", content: "hello" }] }),
  })
  const readBody = spyOn(request, "arrayBuffer")
  const response = await proxyGatewayRequest(request)
  expect(readBody).toHaveBeenCalledTimes(1)
  expect(mocks.createGatewayUsageEvent.mock.calls.map(call => call[0])).toMatchObject([
    { requestedModel: "coding-fallback", gatewayModelId: "p-a/a" },
    { requestedModel: "coding-fallback", gatewayModelId: "p-b/b" },
  ])
  expect(response.status).toBe(200)
  await expect(response.json()).resolves.toEqual({ id: "response-from-b" })
  const forwardedModels = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls.map((call) => JSON.parse(String(call[1]?.body)).model)
  expect(forwardedModels).toEqual(["a", "b"])
})

test("public combo response preserves converted quota status and hides its internal marker", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", protocol: "anthropic-messages", enabled: true }])
  mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true }])
  mocks.listCombos.mockResolvedValue([{ id: "combo", combo: "quota", name: "Quota", members: [{ modelId: "p/a" }] }])
  const fetchMock = spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => Response.json({ error: { type: "billing_error", message: "See billing", details: { error_code: "usage_limit_reached" } } }, { status: 429 })))
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST", headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "quota", messages: [{ role: "user", content: "hello" }] }),
  }))
  expect(response.status).toBe(429)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(response.headers.has("x-rawroute-quota-failure")).toBe(false)
  expect(await response.json()).toMatchObject({ error: { message: "See billing" } })
})

test("does not try another combo member after a streaming response is exposed", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", protocol: "openai-chat", authType: "none", enabled: true }])
  mocks.listModels.mockResolvedValue(["a", "b"].map((id) => ({ id, providerId: "p", gatewayModelId: `p/${id}`, name: id, upstreamModel: id, enabled: true })))
  mocks.listCombos.mockResolvedValue([{ id: "combo", combo: "streaming", name: "Streaming", members: [{ modelId: "p/a" }, { modelId: "p/b" }] }])
  const calls: string[] = []
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => {
    calls.push(String(JSON.parse(String(init?.body)).model))
    return new Response('data: {"id":"chunk","object":"chat.completion.chunk","created":1,"model":"a","choices":[{"index":0,"delta":{"content":"started"},"finish_reason":null}]}\n\n', { headers: { "content-type": "text/event-stream" } })
  }))
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "streaming", messages: [{ role: "user", content: "hello" }], stream: true }),
  }))
  expect(response.status).toBe(200)
  const reader = response.body!.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("started")
  await reader.cancel()
  expect(calls).toEqual(["a"])
  await drainBackgroundTasks()
})

test("does not install combo affinity for a stream without a terminal event", async () => {
  mocks.listProviders.mockResolvedValue([
    { id: "p-a", name: "Provider A", prefix: "a", baseUrl: "https://provider-a.test/v1", protocol: "openai-chat", authType: "none", enabled: true },
    { id: "p-b", name: "Provider B", prefix: "b", baseUrl: "https://provider-b.test/v1", protocol: "openai-chat", authType: "none", enabled: true },
  ])
  mocks.listModels.mockResolvedValue([
    { id: "a", providerId: "p-a", gatewayModelId: "a/model", name: "A", upstreamModel: "a", enabled: true },
    { id: "b", providerId: "p-b", gatewayModelId: "b/model", name: "B", upstreamModel: "b", enabled: true },
  ])
  mocks.listCombos.mockResolvedValue([{ id: "incomplete-stream-combo", combo: "incomplete-stream", name: "Incomplete stream", members: [{ modelId: "a/model" }, { modelId: "b/model" }] }])
  const models: string[] = []
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => {
    const model = JSON.parse(String(init?.body)).model as string
    models.push(model)
    if (models.length === 1) return Response.json({ error: { type: "rate_limit_error", message: "Rate limit exceeded." } }, { status: 429, headers: { "retry-after": "3600" } })
    if (models.length === 2) return new Response('data: {"id":"chunk","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n', { headers: { "content-type": "text/event-stream" } })
    return Response.json({ id: "complete" })
  }))

  const largeContent = "x".repeat(320_000)
  const first = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json", "session-id": "incomplete-stream-session" },
    body: JSON.stringify({ model: "incomplete-stream", messages: [{ role: "user", content: largeContent }], stream: true }),
  }))
  expect(first.status).toBe(200)
  await first.text()
  await drainBackgroundTasks()
  expect(models).toEqual(["a", "b"])

  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => 0, random: () => 0, wait: async () => undefined })
  const second = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json", "session-id": "incomplete-stream-session" },
    body: JSON.stringify({ model: "incomplete-stream", messages: [{ role: "user", content: largeContent }] }),
  }))
  expect(second.status).toBe(200)
  expect(models).toEqual(["a", "b", "a"])
})

test("does not install combo affinity for empty or nested-error JSON responses", async () => {
  mocks.listProviders.mockResolvedValue([
    { id: "p-a", name: "Provider A", prefix: "a", baseUrl: "https://provider-a.test/v1", protocol: "openai-responses", authType: "none", enabled: true },
    { id: "p-b", name: "Provider B", prefix: "b", baseUrl: "https://provider-b.test/v1", protocol: "openai-responses", authType: "none", enabled: true },
  ])
  mocks.listModels.mockResolvedValue([
    { id: "a", providerId: "p-a", gatewayModelId: "a/model", name: "A", upstreamModel: "a", enabled: true },
    { id: "b", providerId: "p-b", gatewayModelId: "b/model", name: "B", upstreamModel: "b", enabled: true },
  ])
  mocks.listCombos.mockResolvedValue([{ id: "invalid-json-completion", combo: "invalid-json-completion", name: "Invalid JSON completion", members: [{ modelId: "a/model" }, { modelId: "b/model" }] }])
  const sent: string[] = []
  let aCalls = 0
  let invalidResponse: Record<string, unknown> = {}
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => {
    const model = JSON.parse(String(init?.body)).model as string
    sent.push(model)
    if (model === "b") return Response.json(invalidResponse)
    aCalls++
    return aCalls % 2 === 1
      ? Response.json({ error: { type: "rate_limit_error", message: "Rate limit exceeded." } }, { status: 429, headers: { "retry-after": "0" } })
      : Response.json({ id: "valid-response", output: [{ type: "message", content: "ok" }] })
  }))

  const input = "x".repeat(320_000)
  for (const [session, body] of [["empty-json", {}], ["nested-error-json", { response: { error: { message: "failed" } } }]] as const) {
    aCalls = 0
    invalidResponse = body
    for (let requestIndex = 0; requestIndex < 2; requestIndex++) {
      const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
        method: "POST",
        headers: { authorization: "Bearer gateway-secret", "content-type": "application/json", "session-id": session },
        body: JSON.stringify({ model: "invalid-json-completion", input }),
      }))
      expect(response.status).toBe(200)
      await response.text()
    }
  }

  expect(sent).toEqual(["a", "b", "a", "a", "b", "a"])
})

test("sends combo reasoning overrides in the request body without suffixing projected model IDs", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", protocol: "openai-chat", enabled: true }])
  mocks.listModels.mockResolvedValue([
    { id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a-upstream", enabled: true, createdAt: new Date().toISOString() },
  ])
  mocks.listCombos.mockResolvedValue([{
    id: "combo-1",
    combo: "reasoning-combo",
    name: "Reasoning combo",
    members: [{ modelId: "p/a", reasoning: { mode: "override", effort: "max" } }],
    createdAt: new Date().toISOString(),
  }])

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "reasoning-combo", messages: [{ role: "user", content: "hello" }], reasoning_effort: "low" }),
  }))

  expect(response.status).toBe(200)
  await response.text()
  const forwarded = JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]?.[1]?.body))
  expect(forwarded).toMatchObject({ model: "a-upstream", reasoning_effort: "max" })
  expect(forwarded.model).not.toContain("(max)")
  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).toMatchObject({ reasoningEffort: "max" })
})

test("does not record a custom combo effort outside the reviewed vocabulary", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", protocol: "openai-chat", enabled: true }])
  mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() }])
  mocks.listCombos.mockResolvedValue([{
    id: "combo-1",
    combo: "custom-reasoning-combo",
    name: "Custom reasoning combo",
    members: [{ modelId: "p/a", reasoning: { mode: "override", effort: "customer-private-value" } }],
    createdAt: new Date().toISOString(),
  }])

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "custom-reasoning-combo", messages: [{ role: "user", content: "hello" }] }),
  }))
  await response.text()

  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).not.toHaveProperty("reasoningEffort")
  const started = mocks.recordLog.mock.calls.find((call) => call[0] === "gateway.request.started")
  expect(started?.[1]).not.toHaveProperty("reasoningEffort")
})

test("deep merges a combo member custom payload and keeps the routed model", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", protocol: "openai-chat", enabled: true }])
  mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a-upstream", enabled: true, createdAt: new Date().toISOString() }])
  mocks.listCombos.mockResolvedValue([{
    id: "combo-1",
    combo: "custom-combo",
    name: "Custom combo",
    members: [{ modelId: "p/a", reasoning: { mode: "inherit" }, customPayload: { temperature: 0.2, response_format: { json_schema: { name: "answer" } } } }],
    createdAt: new Date().toISOString(),
  }])

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "custom-combo", messages: [{ role: "user", content: "hello" }], temperature: 1, response_format: { type: "json_schema" } }),
  }))

  expect(response.status).toBe(200)
  await response.text()
  const forwarded = JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]?.[1]?.body))
  expect(forwarded).toMatchObject({ model: "a-upstream", temperature: 0.2, response_format: { type: "json_schema", json_schema: { name: "answer" } } })
  expect(forwarded.messages).toEqual([{ role: "user", content: "hello" }])
})

test("falls back to another credential and member after an explicit invalid-key rejection", async () => {
  mocks.listProviders.mockResolvedValue([
    { id: "p-a", name: "Provider A", prefix: "p-a", baseUrl: "https://provider-a.test/v1", protocol: "openai-chat", authType: "bearer", enabled: true },
    { id: "p-b", name: "Provider B", prefix: "p-b", baseUrl: "https://provider-b.test/v1", protocol: "openai-chat", authType: "bearer", enabled: true },
  ])
  mocks.listModels.mockResolvedValue([
    { id: "a", providerId: "p-a", gatewayModelId: "p-a/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() },
    { id: "b", providerId: "p-b", gatewayModelId: "p-b/b", name: "B", upstreamModel: "b", enabled: true, createdAt: new Date().toISOString() },
  ])
  mocks.listProviderApiKeys.mockImplementation(async (providerId: string) => [{
    id: `key-${providerId}`, providerId, name: `Key ${providerId}`, key: `secret-${providerId}`, enabled: true, createdAt: new Date().toISOString(),
  }])
  mocks.listCombos.mockResolvedValue([{ id: "combo-1", combo: "coding-fallback", name: "Coding fallback", members: ["p-a/a", "p-b/b"].map(modelId => ({ modelId, reasoning: { mode: "inherit" as const } })), createdAt: new Date().toISOString() }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock()
    .mockResolvedValueOnce(Response.json({ error: { code: "invalid_api_key", message: "Incorrect API key provided" } }, { status: 401, headers: { "retry-after": "3700" } }))
    .mockResolvedValueOnce(Response.json({ id: "response-from-b" })))

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "coding-fallback", messages: [{ role: "user", content: "hello" }] }),
  }))

  expect(response.status).toBe(200)
  expect(globalThis.fetch).toHaveBeenCalledTimes(2)
  const recorded = mocks.createGatewayUsageEvent.mock.calls.map(call => call[0])
  expect(recorded).toHaveLength(2)
  expect(recorded[0]).toMatchObject({ requestedModel: "coding-fallback", gatewayModelId: "p-a/a", attemptIndex: 0, requestFinal: false, status: 401 })
  expect(recorded[1]).toMatchObject({ requestedModel: "coding-fallback", gatewayModelId: "p-b/b", attemptIndex: 1, requestFinal: true, status: 200 })
  expect(recorded[0].requestId).toBeString()
  expect(recorded[0].requestId).toBe(recorded[1].requestId)
  expect(recorded[0].id).not.toBe(recorded[1].id)
  expect(mocks.recordLog).toHaveBeenCalledWith("gateway.request.completed", expect.objectContaining({ status: 200, attempt: 2 }))
})

test("treats provider model cooldown as an immediate fallback signal", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", protocol: "openai-chat", enabled: true }])
  mocks.listModels.mockResolvedValue([
    { id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() },
    { id: "b", providerId: "p", gatewayModelId: "p/b", name: "B", upstreamModel: "b", enabled: true, createdAt: new Date().toISOString() },
  ])
  mocks.listCombos.mockResolvedValue([{ id: "combo-1", combo: "coding-fallback", name: "Coding fallback", members: ["p/a", "p/b"].map(modelId => ({ modelId, reasoning: { mode: "inherit" as const } })), createdAt: new Date().toISOString() }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock()
    .mockResolvedValueOnce(Response.json({ error: { code: "model_cooldown", message: "All credentials for model p/a are cooling down" } }, { status: 429, headers: { "retry-after": "3700" } }))
    .mockResolvedValueOnce(Response.json({ id: "response-from-b" })))

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "coding-fallback", messages: [{ role: "user", content: "hello" }] }),
  }))

  expect(response.status).toBe(200)
  expect(response.headers.has("retry-after")).toBe(false)
  expect(globalThis.fetch).toHaveBeenCalledTimes(2)
})

test("falls back across models after an explicit model_not_found error", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://provider.test/v1", protocol: "openai-chat", authType: "none", headers: {}, enabled: true }])
  mocks.listModels.mockResolvedValue([
    { id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() },
    { id: "b", providerId: "p", gatewayModelId: "p/b", name: "B", upstreamModel: "b", enabled: true, createdAt: new Date().toISOString() },
  ])
  mocks.listCombos.mockResolvedValue([{ id: "combo-1", combo: "coding-fallback", name: "Coding fallback", members: ["p/a", "p/b"].map(modelId => ({ modelId, reasoning: { mode: "inherit" as const } })), createdAt: new Date().toISOString() }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string }
    return body.model === "a"
      ? Response.json({ error: { code: "model_not_found", message: "Model a was not found" } }, { status: 404 })
      : Response.json({ id: "response-from-b" })
  }))

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "coding-fallback", messages: [{ role: "user", content: "hello" }] }),
  }))

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ id: "response-from-b" })
  expect(globalThis.fetch).toHaveBeenCalledTimes(2)
})

test("rotates to a different credential after an explicit invalid-key rejection", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://provider.test/v1", protocol: "openai-chat", authType: "bearer", headers: {}, enabled: true }])
  mocks.listModels.mockResolvedValue([{ id: "m", providerId: "p", gatewayModelId: "p/model", name: "Model", upstreamModel: "upstream-model", enabled: true }])
  mocks.listProviderApiKeys.mockResolvedValue(["first", "second"].map((id, index) => ({
    id, name: id, providerId: "p", key: `secret-${id}`, enabled: true, priority: index, createdAt: "2026-01-01T00:00:00.000Z",
  })))
  const authorizations: string[] = []
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => {
    authorizations.push(new Headers(init?.headers).get("authorization") || "")
    return authorizations.length === 1
      ? Response.json({ error: { code: "invalid_api_key", message: "Incorrect API key provided" } }, { status: 401 })
      : Response.json({ id: "response-from-second-key" })
  }))

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "p/model", messages: [{ role: "user", content: "hello" }] }),
  }))

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ id: "response-from-second-key" })
  expect(authorizations).toHaveLength(2)
  expect(new Set(authorizations)).toEqual(new Set(["Bearer secret-first", "Bearer secret-second"]))
})

for (const [code, hint] of [
  ["model_cooldown", "3700"], ["codex_cooldown", "3700"], ["combo_cooldown", "3700"],
  ["combo_rate_limited", "3700"], ["codex_cooldown", "2"],
] as const) {
  test(`keeps ${code} with a ${hint}s hint private on the original and cached request`, async () => {
    const converted = hint === "2"
    const error = converted ? { error: { code } } : { code }
    const fetchMock = spyOn(fetchTarget, "fetch").mockImplementation(mock(async () =>
      Response.json({ error }, { status: 429, headers: { "retry-after": hint } })))
    const path = converted ? "/v1/chat/completions" : "/v1/responses"
    const input = converted ? { messages: [{ role: "user", content: "hello" }] } : { input: "hello" }
    for (let i = 0; i < 2; i++) {
      const response = await proxyGatewayRequest(new Request(`http://gateway${path}`, {
        method: "POST",
        headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
        body: JSON.stringify({ model: "codex/gpt-5", ...input }),
      }))
      expect(response.status).toBe(503)
      expect(response.headers.has("retry-after")).toBe(false)
      expect(response.headers.get("x-should-retry")).toBe("false")
      expect([...response.headers.keys()].some(name => name.startsWith("x-rawroute-"))).toBe(false)
      await expect(response.json()).resolves.toEqual({ error: { code: "upstream_unavailable", message: "Upstream routing is temporarily unavailable." } })
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mocks.createGatewayUsageEvent).toHaveBeenCalledTimes(1)
    expect(mocks.createGatewayUsageEvent.mock.calls[0]![0]).toMatchObject({ status: 429, requestFinal: true })
  })
}

test("short upstream hints determine the first and second cooldown exactly", async () => {
  let now = 0
  const calls: number[] = []
  const waits: number[] = []
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, wait: async ms => { waits.push(ms); now += ms } })
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => {
    calls.push(now)
    if (calls.length > 2) return Response.json({ id: "recovered" })
    const hint = calls.length === 1 ? "8" : "12"
    return Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429, headers: { "retry-after": hint } })
  }))
  const send = () => proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST", headers: { authorization: "Bearer gateway-secret" },
    body: JSON.stringify({ model: "codex/gpt-5", input: "hello" }),
  }))
  expect((await send()).headers.get("retry-after")).toBe("8")
  now = 7_999
  expect((await send()).headers.get("retry-after")).toBe("1")
  now = 8_000
  expect((await send()).headers.get("retry-after")).toBe("12")
  now = 19_999
  expect((await send()).headers.get("retry-after")).toBe("1")
  now = 20_000
  expect((await send()).status).toBe(200)
  expect(calls).toEqual([0, 8_000, 20_000])
  expect(waits).toEqual([])
})

for (const [source, headers, error, delay] of [
  ["milliseconds", { "retry-after-ms": "150" }, {}, 150],
  ["fractional JSON", {}, { retry_after: "1.25" }, 1_250],
  ["seconds", { "retry-after": "3" }, {}, 3_000],
] as const) {
  test(`waits only the specified delay for a short hint in ${source}`, async () => {
    let now = 0
    const waits: number[] = []
    setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, wait: async ms => { waits.push(ms); now += ms } })
    const upstream = spyOn(fetchTarget, "fetch")
      .mockResolvedValueOnce(Response.json({ error: { code: "rate_limit_exceeded", ...error } }, { status: 429, headers }))
      .mockResolvedValueOnce(Response.json({ id: "recovered" }))
    const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
      method: "POST", headers: { authorization: "Bearer gateway-secret" },
      body: JSON.stringify({ model: "codex/gpt-5", input: "hello" }),
    }))
    expect(response.status).toBe(200)
    expect(waits).toEqual([delay])
    expect(upstream).toHaveBeenCalledTimes(2)
  })
}

for (const [name, status, headers, expected] of [
  ["long seconds", 429, { "retry-after": "300", "retry-after-ms": "3600000" }, 300],
  ["short seconds", 429, { "retry-after": "12", "retry-after-ms": "3600000" }, 12],
  ["milliseconds alone", 503, { "retry-after-ms": "3600000" }, 3600],
  ["partial seconds", 529, { "retry-after-ms": "8500" }, 9],
  ["HTTP date", 503, { "retry-after": new Date(15_000).toUTCString() }, 15],
  ["body instruction alone", 429, {}, 3600],
] as const) {
  test(`uses one effective Retry-After for ${name} in headers, JSON, logs and cooldown`, async () => {
    const error = { code: status === 429 ? "rate_limit_exceeded" : "overloaded_error", retry_after: "3600", resets_in_seconds: 7200 }
    const upstream = spyOn(fetchTarget, "fetch").mockImplementation(mock(async () =>
      Response.json({ error, retry_after: 3600 }, { status, headers })))
    const send = () => proxyGatewayRequest(new Request("http://gateway/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
      body: JSON.stringify({ model: "codex/gpt-5", input: "hello" }),
    }))
    const response = await send()
    expect(response.status).toBe(status)
    expect(response.headers.get("retry-after")).toBe(String(expected))
    expect(response.headers.has("retry-after-ms")).toBe(false)
    expect(await response.json()).toEqual({ error: { ...error, retry_after: String(expected) }, retry_after: expected })
    expect(mocks.recordLog).toHaveBeenCalledWith("gateway.request.failed",
      expect.objectContaining({ status, retryAfter: expected }), { level: "warn" })
    expect((await send()).headers.get("retry-after")).toBe(String(expected))
    expect(upstream).toHaveBeenCalledTimes(1)
  })
}

test("a body reset keeps its public forecast and uses a 30s internal advisory probe", async () => {
  let now = 0
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async () => undefined })
  const upstream = spyOn(fetchTarget, "fetch")
    .mockResolvedValueOnce(Response.json({ error: { code: "rate_limit_exceeded", resets_in_seconds: 3600 } }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ id: "recovered" }))
  const send = () => proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "codex/gpt-5", input: "hello" }),
  }))

  const first = await send()
  expect(first.status).toBe(429)
  expect(first.headers.get("retry-after")).toBe("3600")
  expect(await first.json()).toMatchObject({ error: { resets_in_seconds: 3600 } })
  now = 29_999
  const early = await send()
  expect(early.status).toBe(503)
  expect(early.headers.has("retry-after")).toBe(false)
  expect(upstream).toHaveBeenCalledTimes(1)
  now = 30_000
  expect((await send()).status).toBe(200)
  expect(upstream).toHaveBeenCalledTimes(2)
})

for (const [status, ms] of [[503, "3e3"], [503, "-1"], [502, "1000"], [504, "1000"]] as const) {
  test(`does not replay an ambiguous ${status} with retry-after-ms ${ms}`, async () => {
    const upstream = spyOn(fetchTarget, "fetch").mockImplementation(mock(async () =>
      Response.json({ error: { message: "provider failed" } }, { status, headers: { "retry-after-ms": ms } })))
    const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
      body: JSON.stringify({ model: "codex/gpt-5", input: "hello" }),
    }))
    expect(response.status).toBe(status)
    expect(response.headers.has("retry-after")).toBe(false)
    expect(response.headers.has("retry-after-ms")).toBe(false)
    expect(upstream).toHaveBeenCalledTimes(1)
  })
}

test("does not forward caller routing control headers to the provider", async () => {
  let forwarded: Headers | undefined
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
    forwarded = new Headers(init?.headers)
    return Response.json({ id: "response", output: [] })
  }))
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json", "X-Rawroute-Combo-Terminal": "1" },
    body: JSON.stringify({ model: "codex/gpt-5", input: "hello" }),
  }))
  expect(response.status).toBe(200)
  expect(forwarded?.has("x-rawroute-combo-terminal")).toBe(false)
  expect(response.headers.has("x-rawroute-combo-terminal")).toBe(false)
})

test("unclassified 429 without limit evidence or a valid Retry-After is shaped as a 503", async () => {
  for (const hint of [undefined, "soon"]) {
    const response = await normalizeRoutingFailure(Response.json(
      { error: { message: "temporary failure" } },
      { status: 429, ...(hint ? { headers: { "retry-after": hint } } : {}) },
    ))
    expect(response.status).toBe(503)
    expect(response.headers.has("retry-after")).toBe(false)
    await expect(response.json()).resolves.toEqual({ error: { code: "upstream_unavailable", message: "Upstream routing is temporarily unavailable." } })
  }
})

test("preserves a valid Retry-After on an opaque upstream 429", async () => {
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => Response.json({
    error: { code: "upstream_error", message: "Temporary provider failure" },
  }, { status: 429, headers: { "retry-after": "3700" } })))

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "codex/gpt-5", input: "hello" }),
  }))

  expect(response.status).toBe(429)
  expect(response.headers.get("retry-after")).toBe("3700")
  await expect(response.json()).resolves.toMatchObject({ error: { code: "upstream_error", message: "Temporary provider failure" } })
})

for (const status of [503, 529]) {
  test(`preserves a valid overload Retry-After on upstream ${status}`, async () => {
    const upstream = Response.json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, { status, headers: { "retry-after": "30" } })
    const response = await normalizeRoutingFailure(upstream)
    expect(response.status).toBe(status)
    expect(response.headers.get("retry-after")).toBe("30")
    await expect(response.json()).resolves.toMatchObject({ error: { message: "Overloaded" } })
  })
}

for (const [status, error] of [
  [500, { message: "Internal server error" }],
  [502, { message: "Bad gateway" }],
  [504, { message: "Gateway timeout" }],
  [401, { message: "Unauthorized" }],
  [403, { message: "Forbidden" }],
] as const) {
  test(`does not forward Retry-After or add client instructions on ambiguous upstream ${status}`, async () => {
    const response = await normalizeRoutingFailure(Response.json({ error }, { status, headers: { "retry-after": "30" } }))
    expect(response.status).toBe(status)
    expect(response.headers.has("retry-after")).toBe(false)
    await expect(response.json()).resolves.toEqual({ error })
  })
}

for (const [path, protocol, payload, upstreamError] of [
  ["/v1/chat/completions", "openai-chat", { model: "p/model", messages: [{ role: "user", content: "hello" }] }, { error: { code: "rate_limit_exceeded", message: "Requests per minute exceeded" } }],
  ["/v1/responses", "openai-responses", { model: "p/model", input: "hello" }, { error: { code: "rate_limit_exceeded", message: "Requests per minute exceeded" } }],
  ["/v1/messages", "anthropic-messages", { model: "p/model", max_tokens: 16, messages: [{ role: "user", content: "hello" }] }, { type: "error", error: { type: "rate_limit_error", message: "Rate limit exceeded" } }],
] as const) {
  test(`${path} marks a final throttled failure as non-retryable and preserves Retry-After`, async () => {
    mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://provider.test/v1", protocol, authType: "none", headers: {}, enabled: true }])
    mocks.listModels.mockResolvedValue([{ id: "m", providerId: "p", gatewayModelId: "p/model", name: "Model", upstreamModel: "model", enabled: true }])
    spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => Response.json(upstreamError, {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "120", "x-should-retry": "true" },
    })))

    const response = await proxyGatewayRequest(new Request(`http://gateway${path}`, {
      method: "POST",
      headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
      body: JSON.stringify(payload),
    }))

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("120")
    expect(response.headers.get("x-should-retry")).toBe("false")
  })
}

for (const [path, protocol, payload] of [
  ["/v1/chat/completions", "openai-chat", { model: "p/model", messages: [{ role: "user", content: "hello" }] }],
  ["/v1/responses", "openai-responses", { model: "p/model", input: "hello" }],
  ["/v1/messages", "anthropic-messages", { model: "p/model", max_tokens: 16, messages: [{ role: "user", content: "hello" }] }],
] as const) {
  test(`${path} strips a provider redirect Location without retrying the POST`, async () => {
    mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://provider.test/v1", protocol, authType: "none", headers: {}, enabled: true }])
    mocks.listModels.mockResolvedValue([{ id: "m", providerId: "p", gatewayModelId: "p/model", name: "Model", upstreamModel: "model", enabled: true }])
    const fetchMock = spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => new Response(null, {
      status: 307,
      headers: { location: "https://redirect.example.test/next", "x-should-retry": "true" },
    })))

    const response = await proxyGatewayRequest(new Request(`http://gateway${path}`, {
      method: "POST",
      headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
      body: JSON.stringify(payload),
    }))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(response.ok).toBe(false)
    expect(response.headers.has("location")).toBe(false)
    expect(response.headers.get("x-should-retry")).toBe("false")
  })
}

test("skips an unavailable combo member and does not expose its internal retry marker", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", protocol: "openai-chat", enabled: true }])
  mocks.listModels.mockResolvedValue([
    { id: "b", providerId: "p", gatewayModelId: "p/b", name: "B", upstreamModel: "b", enabled: true, createdAt: new Date().toISOString() },
  ])
  mocks.listCombos.mockResolvedValue([{ id: "combo-1", combo: "coding-fallback", name: "Coding fallback", members: ["p/disabled", "p/b"].map(modelId => ({ modelId, reasoning: { mode: "inherit" as const } })), createdAt: new Date().toISOString() }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock().mockResolvedValue(Response.json({ id: "response-from-b" })))

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "coding-fallback", messages: [{ role: "user", content: "hello" }] }),
  }))

  expect(response.status).toBe(200)
  expect(response.headers.has("x-rawroute-combo-member-unavailable")).toBe(false)
  expect(globalThis.fetch).toHaveBeenCalledTimes(1)
})

test("blocks an excluded combo before trying its members", async () => {
  mocks.listCombos.mockResolvedValue([{ id: "combo-1", combo: "expensive-combo", name: "Expensive combo", members: ["codex/gpt-5"].map(modelId => ({ modelId, reasoning: { mode: "inherit" as const } })), createdAt: new Date().toISOString() }])
  mocks.assertUnlimitedModelsAllowed.mockRejectedValueOnce(new BudgetModelExcludedError("This model is excluded while Unlimited Mode is active."))

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "expensive-combo", input: "hello" }),
  }))

  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({ error: { code: "model_excluded_in_unlimited_mode" } })
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test("skips an excluded combo member and tries the next model", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", protocol: "openai-chat", enabled: true }])
  mocks.listModels.mockResolvedValue([
    { id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() },
    { id: "b", providerId: "p", gatewayModelId: "p/b", name: "B", upstreamModel: "b", enabled: true, createdAt: new Date().toISOString() },
  ])
  mocks.listCombos.mockResolvedValue([{ id: "combo-1", combo: "coding-fallback", name: "Coding fallback", members: ["p/a", "p/b"].map(modelId => ({ modelId, reasoning: { mode: "inherit" as const } })), createdAt: new Date().toISOString() }])
  mocks.getBudgetRequestState.mockRejectedValueOnce(new BudgetModelExcludedError("This model is excluded while Unlimited Mode is active.")).mockResolvedValueOnce({ admission: undefined, usageContext: undefined })
  spyOn(fetchTarget, "fetch").mockImplementation(mock().mockResolvedValue(Response.json({ id: "response-from-b" })))

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "coding-fallback", messages: [{ role: "user", content: "hello" }] }),
  }))

  expect(response.status).toBe(200)
  expect(globalThis.fetch).toHaveBeenCalledTimes(1)
})

test("does not expose the unavailable-member marker outside a combo", async () => {
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "missing/model", messages: [{ role: "user", content: "hello" }] }),
  }))

  expect(response.status).toBe(400)
  expect(response.headers.has("x-rawroute-combo-member-unavailable")).toBe(false)
})

test("normalizes reasoning_effort before forwarding Responses requests", async () => {
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({
      model: "codex/gpt-5",
      input: "hello",
      reasoning_effort: " high ",
      max_tokens: 123,
    }),
  }))
  await response.text()

  const forwarded = JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]?.[1]?.body)) as Record<string, unknown>
  expect(forwarded.reasoning_effort).toBeUndefined()
  expect(forwarded.reasoning).toEqual({ effort: "high" })
  expect(forwarded.max_output_tokens).toBe(123)
  expect(forwarded.max_tokens).toBeUndefined()
})

test("does not inject a provider summary for an explicit null reasoning_effort", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://api.example.com", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true, reasoningSummaries: true }])
  mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() }])
  mocks.listProviderApiKeys.mockResolvedValue([{ id: "key", providerId: "p", name: "Key", key: "secret", enabled: true, createdAt: new Date().toISOString() }])
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "p/a", input: "hello", reasoning_effort: null }),
  }))
  await response.text()

  const forwarded = JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]?.[1]?.body)) as Record<string, unknown>
  expect(forwarded).not.toHaveProperty("reasoning_effort")
  expect(forwarded).not.toHaveProperty("reasoning")
})

test("strips Expect before forwarding a provider request", async () => {
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json", expect: "100-continue" },
    body: JSON.stringify({ model: "codex/gpt-5", input: "hello" }),
  }))
  await response.text()

  const forwardedHeaders = new Headers((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]?.[1]?.headers)
  expect(forwardedHeaders.has("expect")).toBe(false)
})

test("accepts meaningful terminal stream output even when usage is missing", async () => {
  expect(isTerminalStreamEvent("message_stop", {})).toBe(true)
  expect(isTerminalStreamEvent("", { type: "response.completed" })).toBe(true)

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"status":"completed","output":[{"id":"item-1"}]}}\n\n'))
      controller.close()
    },
  })
  await expect(collectStreamUsage(stream)).resolves.toMatchObject({ completedNormally: true, terminalEventSeen: true, usage: undefined })
})

test("rejects DONE alone and incomplete response events as completed streams", async () => {
  const done = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
      controller.close()
    },
  })
  await expect(collectStreamUsage(done)).resolves.toMatchObject({ completedNormally: false, terminalEventSeen: true })

  const incomplete = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","output":[{"id":"partial"}]}}\n\n'))
      controller.close()
    },
  })
  await expect(collectStreamUsage(incomplete)).resolves.toMatchObject({ completedNormally: false, terminalEventSeen: true })
})

test("merges Anthropic input and cache usage from separate stream events", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode([
        "event: message_start",
        'data: {"type":"message_start","message":{"usage":{"input_tokens":120,"cache_creation_input_tokens":30,"cache_read_input_tokens":850}}}',
        "",
        "event: message_delta",
        'data: {"type":"message_delta","usage":{"output_tokens":4}}',
        "",
        "event: message_stop",
        'data: {"type":"message_stop"}',
        "",
      ].join("\n")))
      controller.close()
    },
  })

  await expect(collectStreamUsage(stream)).resolves.toMatchObject({
    completedNormally: true,
    terminalEventSeen: true,
    usage: { input: 1_000, cached: 850, cacheCreation: 30, output: 4 },
  })
})

test("marks a stream without a terminal event as incomplete", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\n"))
      controller.close()
    },
  })
  await expect(collectStreamUsage(stream)).resolves.toMatchObject({ completedNormally: false, terminalEventSeen: false })
})

test("routes Codex models through the authenticated workspace namespace", async () => {
  const provider = { id: "codex", name: "Codex", prefix: "codex", enabled: true }
  const model = {
    id: "codex-model",
    providerId: "codex",
    gatewayModelId: "codex/gpt-5",
    name: "gpt-5",
    upstreamModel: "gpt-5",
    source: "builtin",
    enabled: true,
    createdAt: "2026-08-08T00:00:00.000Z",
  }
  mocks.listProviders.mockResolvedValue([provider])
  mocks.listModels.mockResolvedValue([model])

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "codex/gpt-5", input: "hello" }),
  }))
  await response.text()

  const forwarded = JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]?.[1]?.body)) as Record<string, unknown>
  expect(forwarded.model).toBe("gpt-5")
})

test("routes non-Codex models directly to the configured upstream model", async () => {
  const provider = { id: "provider-a", name: "Bynara", prefix: "bynara", protocol: "openai-chat", authType: "none", enabled: true }
  const model = {
    id: "model-a",
    providerId: provider.id,
    gatewayModelId: "bynara/model-a",
    name: "Model A",
    upstreamModel: "upstream-a",
    enabled: true,
    createdAt: "2026-08-08T00:00:00.000Z",
  }
  mocks.listProviders.mockResolvedValue([provider])
  mocks.listModels.mockResolvedValue([model])

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "bynara/model-a", messages: [{ role: "user", content: "hello" }] }),
  }))
  await response.text()

  const forwarded = JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]?.[1]?.body)) as Record<string, unknown>
  expect(forwarded.model).toBe("upstream-a")
})

test("forwards external Responses providers directly and preserves xhigh", async () => {
  const provider = { id: "provider-a", name: "Halotec", prefix: "ht", baseUrl: "https://api.example.test/v1/", protocol: "openai-responses", authType: "bearer", headers: { "x-tenant": "rawroute" }, enabled: true }
  mocks.listProviders.mockResolvedValue([provider])
  mocks.listProviderApiKeys.mockResolvedValue([{ id: "key-a", key: "provider-secret", enabled: true, priority: 1, createdAt: "2026-01-01T00:00:00.000Z" }])
  mocks.listModels.mockResolvedValue([{ id: "model-a", providerId: provider.id, gatewayModelId: "ht/gpt-5.6-luna", name: "Luna", upstreamModel: "gpt-5.6-luna", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" }])

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "ht/gpt-5.6-luna", input: [{ role: "user", content: "hello" }], reasoning: { effort: "xhigh", summary: "auto" }, include: ["reasoning.encrypted_content"], stream: false }),
  }))
  await response.text()

  const call = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]
  expect(String(call[0])).toBe("https://api.example.test/v1/responses")
  const forwarded = JSON.parse(String(call[1]?.body)) as Record<string, unknown>
  expect(forwarded).toMatchObject({ model: "gpt-5.6-luna", reasoning: { effort: "xhigh", summary: "auto" }, include: ["reasoning.encrypted_content"] })
  expect(forwarded).not.toHaveProperty("reasoning_effort")
  expect(mocks.recordLog).toHaveBeenCalledWith("gateway.request.started", expect.objectContaining({ model: "ht/gpt-5.6-luna", reasoningEffort: "xhigh", messageCount: 1 }))
})

test("translates Chat ingress once before calling a Responses provider", async () => {
  const provider = { id: "provider-a", name: "Responses", prefix: "r", baseUrl: "https://api.example.test", protocol: "openai-responses", authType: "none", headers: {}, enabled: true }
  mocks.listProviders.mockResolvedValue([provider])
  mocks.listModels.mockResolvedValue([{ id: "model-a", providerId: provider.id, gatewayModelId: "r/model-a", name: "A", upstreamModel: "model-a", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" }])
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", { method: "POST", headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" }, body: JSON.stringify({ model: "r/model-a", messages: [{ role: "user", content: "hello" }], reasoning_effort: "xhigh" }) }))
  await response.text()
  const call = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]
  expect(String(call[0])).toBe("https://api.example.test/v1/responses")
  expect(JSON.parse(String(call[1]?.body))).toMatchObject({ model: "model-a", input: [{ role: "user", content: "hello" }], reasoning: { effort: "xhigh" } })
})

test("streams native Responses SSE while collecting terminal usage", async () => {
  const provider = { id: "provider-a", name: "Responses", prefix: "r", baseUrl: "https://api.example.test/v1", protocol: "openai-responses", authType: "none", headers: {}, enabled: true }
  mocks.listProviders.mockResolvedValue([provider])
  mocks.listModels.mockResolvedValue([{ id: "model-a", providerId: provider.id, gatewayModelId: "r/model-a", name: "A", upstreamModel: "model-a", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => {
    expect(JSON.parse(String(init?.body))).toMatchObject({ reasoning: { effort: "xhigh" }, stream: true })
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello"}\n\n'))
        controller.enqueue(new TextEncoder().encode('event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":1}}}\n\n'))
        controller.close()
      },
    }), { headers: { "content-type": "text/event-stream" } })
  }))

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "r/model-a", input: "hello", reasoning_effort: "xhigh", stream: true }),
  }))
  const reader = response.body!.getReader()
  const first = await reader.read()
  expect(new TextDecoder().decode(first.value)).toContain("response.output_text.delta")
  while (!(await reader.read()).done) {}
  await drainBackgroundTasks()
  expect(mocks.createGatewayUsageEvent).toHaveBeenCalledWith(expect.objectContaining({ metrics: { input: 3, output: 1 }, status: 200, reasoningEffort: "xhigh", requestedModel: "r/model-a", requestId: expect.any(String), attemptIndex: 0, requestFinal: true }), undefined)
})

test("logs the received protocol and the saved provider protocol", async () => {
  const provider = { id: "provider-a", name: "Nara", prefix: "nara", protocol: "openai-chat", authType: "bearer", enabled: true }
  mocks.listProviders.mockResolvedValue([provider])
  mocks.listModels.mockResolvedValue([{
    id: "model-a",
    providerId: provider.id,
    gatewayModelId: "nara/grok-4.5",
    name: "Grok 4.5",
    upstreamModel: "grok-4.5",
    enabled: true,
    createdAt: "2026-08-08T00:00:00.000Z",
  }])

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/messages", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "nara/grok-4.5", max_tokens: 32, messages: [{ role: "user", content: "hello" }] }),
  }))
  await response.text()

  const events = mocks.recordLog.mock.calls.map((call) => call[0])
  expect(events).toContain("gateway.request.started")
  expect(mocks.recordLog).toHaveBeenCalledWith("gateway.request.started", expect.objectContaining({ model: "nara/grok-4.5", protocol: "anthropic-messages", upstreamProtocol: "openai-chat" }))
})

test("routes every supported client/provider protocol direction", async () => {
  const { POST } = await import("../../../packages/gateway-ai/src/server/routes/v1/proxy")
  const cases = [
    { name: "openai-responses to openai-chat", providerProtocol: "openai-chat" as const, path: "/v1/responses", body: { model: "model-alias", input: "hello", store: false } },
    { name: "openai-chat to openai-responses", providerProtocol: "openai-responses" as const, path: "/v1/chat/completions", body: { model: "bynara/model-a", messages: [{ role: "user", content: "hello" }] } },
    { name: "openai-responses to anthropic-messages", providerProtocol: "anthropic-messages" as const, path: "/v1/responses", body: { model: "model-alias", input: "hello", store: false } },
    { name: "anthropic-messages to openai-responses", providerProtocol: "openai-responses" as const, path: "/v1/messages", body: { model: "bynara/model-a", max_tokens: 32, messages: [{ role: "user", content: "hello" }] } },
    { name: "openai-chat to anthropic-messages", providerProtocol: "anthropic-messages" as const, path: "/v1/chat/completions", body: { model: "bynara/model-a", messages: [{ role: "user", content: "hello" }] } },
    { name: "anthropic-messages to openai-chat", providerProtocol: "openai-chat" as const, path: "/v1/messages", body: { model: "bynara/model-a", max_tokens: 32, messages: [{ role: "user", content: "hello" }] } },
  ]

  for (const scenario of cases) {
    mock.clearAllMocks()
    const provider = { id: "provider-a", name: "Bynara", prefix: "bynara", baseUrl: "https://api.example.test/v1", protocol: scenario.providerProtocol, authType: "none", headers: {}, enabled: true }
    mocks.listProviders.mockResolvedValue([provider])
    mocks.listModels.mockResolvedValue([{
      id: "model-a",
      providerId: provider.id,
      gatewayModelId: "bynara/model-a",
      name: "Model A",
      upstreamModel: "upstream-a",
      enabled: true,
      requestDefaults: { payload: { temperature: 0.4 } },
      createdAt: "2026-08-08T00:00:00.000Z",
    }])
    mocks.listAliases.mockResolvedValue([{ alias: "model-alias", name: "Model alias", targetModelId: "bynara/model-a" }])
    const fetchMock = mock(async () => {
      if (scenario.providerProtocol === "openai-chat") return Response.json({ id: "chat-1", object: "chat.completion", created: 1, model: "upstream-a", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      if (scenario.providerProtocol === "openai-responses") return Response.json({ id: "resp-1", object: "response", created_at: 1, status: "completed", model: "upstream-a", output: [{ id: "msg-1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } })
      return Response.json({ id: "msg-1", type: "message", role: "assistant", model: "upstream-a", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } })
    })
    spyOn(fetchTarget, "fetch").mockImplementation(fetchMock)

    const response = await POST(new Request(`http://gateway${scenario.path}`, {
      method: "POST",
      headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
      body: JSON.stringify(scenario.body),
    }))

    expect(response.status, scenario.name).toBe(200)
    await response.text()
    const fetchCalls = (fetchMock as unknown as ReturnType<typeof mock>).mock.calls
    expect(String(fetchCalls[0]?.[0]), scenario.name).toContain(scenario.providerProtocol === "openai-responses" ? "/v1/responses" : scenario.providerProtocol === "anthropic-messages" ? "/v1/messages" : "/v1/chat/completions")
    const forwarded = JSON.parse(String(fetchCalls[0]?.[1]?.body)) as Record<string, unknown>
    expect(forwarded, scenario.name).toMatchObject({ model: "upstream-a", temperature: 0.4 })
    if (scenario.path === "/v1/responses") {
      expect(forwarded.messages, scenario.name).toEqual(scenario.providerProtocol === "anthropic-messages"
        ? [{ role: "user", content: [{ type: "text", text: "hello" }] }]
        : [{ role: "user", content: "hello" }])
    }
  }
})

test("rejects unknown runtime models before calling the backend", async () => {
  const provider = { id: "codex", name: "Codex", prefix: "codex", enabled: true }
  mocks.listProviders.mockResolvedValue([provider])
  mocks.listModels.mockResolvedValue([])

  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "codex/old", input: "hello" }),
  }))

  expect(response.status).toBe(400)
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test("reports a Rosetta request error before budget admission or upstream I/O", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "anthropic", name: "Anthropic", prefix: "a", baseUrl: "https://anthropic.test", protocol: "anthropic-messages", authType: "none", enabled: true }])
  mocks.listModels.mockResolvedValue([{ id: "a-model", providerId: "anthropic", gatewayModelId: "a/model", name: "Model", upstreamModel: "model", enabled: true }])
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({
      model: "a/model",
      messages: [{ role: "user", content: [{ type: "file", file: { file_id: "file-1" } }] }],
    }),
  }))
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ error: { code: "unsupported_protocol_conversion", message: "no file data found" } })
  expect(globalThis.fetch).not.toHaveBeenCalled()
  expect(mocks.getBudgetRequestState).not.toHaveBeenCalled()
  expect(mocks.reserveBudgetAdmission).not.toHaveBeenCalled()
})

test("preserves an Anthropic rate-limit classification with its full Retry-After across Chat conversion", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "anthropic", name: "Anthropic", prefix: "a", baseUrl: "https://anthropic.test", protocol: "anthropic-messages", authType: "none", enabled: true }])
  mocks.listModels.mockResolvedValue([{ id: "a-model", providerId: "anthropic", gatewayModelId: "a/model", name: "Model", upstreamModel: "model", enabled: true }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Please wait before trying again." } }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": "80" },
  })))
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "a/model", messages: [{ role: "user", content: "hello" }] }),
  }))
  expect(response.status).toBe(429)
  expect(response.headers.get("retry-after")).toBe("80")
  await expect(response.json()).resolves.toMatchObject({ error: { type: "rate_limit_error", message: "Please wait before trying again." } })
})

for (const [name, status, body, contentType, retryAfter, posts] of [
  ["plain-text 429", 429, "Too many requests", "text/plain", undefined, 2],
  ["nested-JSON 429", 429, JSON.stringify({ error: { error: { code: "rate_limit_exceeded" } } }), "application/json", undefined, 2],
  ["explicit gateway_timeout 503", 503, JSON.stringify({ error: { code: "gateway_timeout" } }), "application/json", "60", 1],
] as const) {
  test(`${name} stays public-safe after protocol conversion (${posts} POST${posts === 1 ? "" : "s"})`, async () => {
    mocks.listProviders.mockResolvedValue([{ id: "anthropic", name: "Anthropic", prefix: "a", baseUrl: "https://anthropic.test", protocol: "anthropic-messages", authType: "none", enabled: true }])
    mocks.listModels.mockResolvedValue([{ id: "a-model", providerId: "anthropic", gatewayModelId: "a/model", name: "Model", upstreamModel: "model", enabled: true }])
    const fetchMock = spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => new Response(body, {
      status,
      headers: { "content-type": contentType, ...(retryAfter ? { "retry-after": retryAfter } : {}) },
    })))
    const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
      body: JSON.stringify({ model: "a/model", messages: [{ role: "user", content: "hello" }] }),
    }))
    expect(fetchMock).toHaveBeenCalledTimes(posts)
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === "POST")).toBe(true)
    expect(response.status).toBe(status)
    expect(response.headers.get("x-should-retry")).toBe("false")
    expect(response.headers.has("retry-after")).toBe(false)
    expect([...response.headers.keys()].filter((key) => key.startsWith("x-rawroute-"))).toEqual([])
  })
}

function chatUpstreamUsageStream() {
  return [
    'data: {"id":"chat-usage","object":"chat.completion.chunk","created":1,"model":"upstream-chat","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n',
    'data: {"id":"chat-usage","object":"chat.completion.chunk","created":1,"model":"upstream-chat","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    'data: {"id":"chat-usage","object":"chat.completion.chunk","created":1,"model":"upstream-chat","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"prompt_tokens_details":{"cached_tokens":3,"cache_write_tokens":2}}}\n\n',
    "data: [DONE]\n\n",
  ].join("")
}

for (const native of [undefined, { prompt_tokens: 123, completion_tokens: 7, total_tokens: 130 }]) {
  test(native ? "uses native Chat usage even when JSON is labeled text/plain" : "keeps missing Chat usage eligible for estimated settlement after Messages conversion", async () => {
    mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://provider.test/v1", protocol: "openai-chat", authType: "none", headers: {}, enabled: true }])
    mocks.listModels.mockResolvedValue([{ id: "m", providerId: "p", gatewayModelId: "p/model", name: "Model", upstreamModel: "upstream-chat", enabled: true }])
    const estimatedUsage = { input: 9, output: 5 }
    mocks.getBudgetRequestState.mockResolvedValueOnce({ estimatedUsage, estimatedCostMicros: 17 })
    spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => new Response(JSON.stringify({
      id: "chat-1", object: "chat.completion", created: 1, model: "upstream-chat",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: native,
    }), { headers: { "content-type": native ? "text/plain" : "application/json" } })))
    const response = await proxyGatewayRequest(new Request("http://gateway/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
      body: JSON.stringify({ model: "p/model", max_tokens: 16, messages: [{ role: "user", content: "hello" }] }),
    }))
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("application/json")
    expect(await response.json()).toMatchObject({ type: "message", content: [{ type: "text", text: "ok" }] })
    const event = mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]
    expect(event.metrics).toEqual(native ? { input: 123, output: 7 } : undefined)
    expect(event).toMatchObject({ estimatedUsage, assumedCostMicros: 17 })
  })
}

test("requests upstream Chat usage for settlement without exposing an unsolicited Chat usage chunk", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://provider.test/v1", protocol: "openai-chat", authType: "none", headers: {}, enabled: true }])
  mocks.listModels.mockResolvedValue([{ id: "m", providerId: "p", gatewayModelId: "p/model", name: "Model", upstreamModel: "upstream-chat", enabled: true }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => {
    const sent = JSON.parse(String(init?.body)) as Record<string, unknown>
    expect(sent.stream_options).toMatchObject({ include_usage: true })
    return new Response(chatUpstreamUsageStream(), { headers: { "content-type": "text/event-stream" } })
  }))
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "p/model", messages: [{ role: "user", content: "hello" }], stream: true }),
  }))
  expect(response.status).toBe(200)
  const clientStream = await response.text()
  await drainBackgroundTasks()
  expect(clientStream).toContain("ok")
  expect(clientStream).not.toContain('"usage":')
  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).toMatchObject({ metrics: { input: 10, output: 2, cached: 3, cacheCreation: 2 }, status: 200 })
})

test("requests upstream Chat usage and returns usage in a Responses completion", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://provider.test/v1", protocol: "openai-chat", authType: "none", headers: {}, enabled: true }])
  mocks.listModels.mockResolvedValue([{ id: "m", providerId: "p", gatewayModelId: "p/model", name: "Model", upstreamModel: "upstream-chat", enabled: true }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => {
    expect(JSON.parse(String(init?.body))).toMatchObject({ stream_options: { include_usage: true } })
    return new Response(chatUpstreamUsageStream(), { headers: { "content-type": "text/event-stream" } })
  }))
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "p/model", input: "hello", stream: true }),
  }))
  expect(response.status).toBe(200)
  const clientStream = await response.text()
  await drainBackgroundTasks()
  expect(clientStream).toContain("response.completed")
  expect(clientStream).toContain('"cached_tokens":3')
  expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).toMatchObject({ metrics: { input: 10, output: 2, cached: 3, cacheCreation: 2 }, status: 200 })
})

test("does not claim wildcard Gemini or Codex proxy coverage", async () => {
  for (const path of ["/v1beta/models/gemini:generateContent", "/backend-api/codex/anything-else"]) {
    const response = await proxyGatewayRequest(new Request(`http://gateway${path}`, {
      method: "POST",
      headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
      body: JSON.stringify({ model: "p/a", contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
    }))
    expect(response.status).toBe(404)
  }
  expect(globalThis.fetch).not.toHaveBeenCalled()
  expect(mocks.getBudgetRequestState).not.toHaveBeenCalled()
})

function budgetComboFixture() {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", protocol: "openai-chat", enabled: true }])
  mocks.listModels.mockResolvedValue(["a", "b"].map((id) => ({ id, providerId: "p", gatewayModelId: `p/${id}`, name: id, upstreamModel: id, enabled: true, createdAt: new Date().toISOString() })))
  mocks.listCombos.mockResolvedValue([{ id: "combo-1", combo: "budget-fallback", name: "Budget fallback", members: ["p/a", "p/b"].map(modelId => ({ modelId })), createdAt: new Date().toISOString() }])
  return new Request("http://gateway/v1/chat/completions", { method: "POST", headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" }, body: JSON.stringify({ model: "budget-fallback", messages: [{ role: "user", content: "hello" }] }) })
}

test("falls back after a member budget denial and retains the requested combo for admission", async () => {
  const request = budgetComboFixture()
  mocks.getBudgetRequestState.mockRejectedValueOnce(new BudgetDeniedError("Weekly budget exceeded.", 60))
  const response = await proxyGatewayRequest(request)
  expect(response.status).toBe(200)
  expect(mocks.getBudgetRequestState).toHaveBeenCalledTimes(2)
  expect(mocks.getBudgetRequestState.mock.calls.map((call) => [call[1], call[6]])).toEqual([["p/a", "budget-fallback"], ["p/b", "budget-fallback"]])
  expect(globalThis.fetch).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]?.[1]?.body)).model).toBe("b")
  expect(response.headers.has("x-rawroute-combo-member-unavailable")).toBe(false)
})

test("all budget-denied combo members return the budget error without calling upstream", async () => {
  const request = budgetComboFixture()
  mocks.getBudgetRequestState.mockRejectedValue(new BudgetDeniedError("Weekly budget exceeded.", 60))
  const response = await proxyGatewayRequest(request)
  expect(response.status).toBe(429)
  expect(response.headers.get("retry-after")).toBe("60")
  expect(response.headers.has("x-rawroute-combo-member-unavailable")).toBe(false)
  expect(response.headers.has("x-rawroute-combo-terminal")).toBe(false)
  expect(globalThis.fetch).not.toHaveBeenCalled()
  // Restore the default implementation for subsequent tests.
  mocks.getBudgetRequestState.mockResolvedValue({ admission: undefined, usageContext: undefined })
})

test("provider reasoning summaries opt-in appends summary auto unless request or model settings win", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://api.example.com", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true, reasoningSummaries: true }])
  mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() }])
  mocks.listProviderApiKeys.mockResolvedValue([{ id: "key", providerId: "p", name: "Key", key: "secret", enabled: true, createdAt: new Date().toISOString() }])
  const send = (body: Record<string, unknown>) => proxyGatewayRequest(new Request("http://gateway/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "p/a", input: "hello", ...body }),
  }))
  const forwarded = async () => JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls.at(-1)?.[1]?.body))
  await (await send({})).text()
  expect(await forwarded()).toMatchObject({ reasoning: { summary: "auto" } })
  await (await send({ reasoning: { effort: "high", summary: "detailed" } })).text()
  expect(await forwarded()).toMatchObject({ reasoning: { effort: "high", summary: "detailed" } })

})

test("chat clients receive upstream thinking summaries when the provider opts in", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://api.example.com", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true, reasoningSummaries: true }])
  mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() }])
  mocks.listProviderApiKeys.mockResolvedValue([{ id: "key", providerId: "p", name: "Key", key: "secret", enabled: true, createdAt: new Date().toISOString() }])
  spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => Response.json({
    id: "resp_1", object: "response", status: "completed",
    output: [
      { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "**Thinking hard**" }] },
      { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] },
    ],
    usage: { input_tokens: 1, output_tokens: 2, output_tokens_details: { reasoning_tokens: 1 } },
  })))
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "p/a", messages: [{ role: "user", content: "hi" }], reasoning_effort: "low" }),
  }))
  const chat = await response.json()
  expect(chat.choices[0].message.reasoning).toBe("**Thinking hard**")
  const forwarded = JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls.at(-1)?.[1]?.body))
  expect(forwarded.reasoning).toEqual({ effort: "low" })
})

test("provider reasoning summaries yield to explicit client and combo reasoning policies", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://api.example.com", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true, reasoningSummaries: true }])
  mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() }])
  mocks.listProviderApiKeys.mockResolvedValue([{ id: "key", providerId: "p", name: "Key", key: "secret", enabled: true, createdAt: new Date().toISOString() }])
  const sendCombo = async (member: Record<string, unknown>, body: Record<string, unknown> = {}) => {
    mocks.listCombos.mockResolvedValue([{ id: "combo-1", combo: "policy-combo", name: "Policy combo", members: [member], createdAt: new Date().toISOString() }])
    const response = await proxyGatewayRequest(new Request("http://gateway/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
      body: JSON.stringify({ model: "policy-combo", input: "hello", ...body }),
    }))
    await response.text()
    return JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls.at(-1)?.[1]?.body)) as { reasoning?: unknown }
  }

  expect((await sendCombo({ modelId: "p/a", reasoning: { mode: "inherit" } })).reasoning).toEqual({ summary: "auto" })
  expect((await sendCombo({ modelId: "p/a", reasoning: { mode: "override", effort: "high" } })).reasoning).toEqual({ effort: "high" })
  expect((await sendCombo({ modelId: "p/a", reasoning: { mode: "provider-default" } })).reasoning).toEqual({summary:"auto"})
  expect((await sendCombo({ modelId: "p/a", reasoning: { mode: "inherit" } }, { reasoning: { effort: "none" } })).reasoning).toEqual({ effort: "none" })
  expect((await sendCombo({ modelId: "p/a", reasoning: { mode: "inherit" } }, { reasoning: null })).reasoning).toBeNull()
})

test("provider reasoning summaries do not override a resolved model effort or explicit client summary", async () => {
  mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://api.example.com", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true, reasoningSummaries: true }])
  mocks.listModels.mockResolvedValue([{ id: "a", providerId: "p", gatewayModelId: "p/a", name: "A", upstreamModel: "a", enabled: true, createdAt: new Date().toISOString() }])
  mocks.listProviderApiKeys.mockResolvedValue([{ id: "key", providerId: "p", name: "Key", key: "secret", enabled: true, createdAt: new Date().toISOString() }])
  const resolved = await resolveGatewayModel("p/a")
  const prepare = (body: Record<string, unknown>, model: ResolvedGatewayModel = resolved) =>
    JSON.parse(new TextDecoder().decode(prepareProviderRequest(new TextEncoder().encode(JSON.stringify(body)), model, "openai-responses").body)) as { reasoning?: unknown }
  expect(prepare({ model: "p/a", input: "hello" }, { ...resolved, reasoningEffort: "high" }).reasoning).toEqual({ effort: "high" })
  expect(prepare({ model: "p/a", input: "hello", reasoning: { effort: "high", summary: "detailed" } }).reasoning).toEqual({ effort: "high", summary: "detailed" })
  expect(prepare({ model: "p/a", input: "hello" }).reasoning).toEqual({ summary: "auto" })
})

test("skips an incompatible combo member before reservation and dispatches all requested Chat choices once", async () => {
  mocks.listProviders.mockResolvedValue(["openai-responses", "openai-chat"].map((protocol, i) => ({
    id: String(i), name: protocol, prefix: "p" + i, baseUrl: "https://provider.test/v1", protocol, authType: "none", headers: {}, enabled: true,
  })))
  mocks.listModels.mockResolvedValue(["responses", "chat"].map((id, i) => ({
    id, name: id, providerId: String(i), gatewayModelId: "p" + i + "/" + id, upstreamModel: id, enabled: true,
  })))
  mocks.listCombos.mockResolvedValue([{ id: "combo", combo: "choices", name: "Choices", members: [{ modelId: "p0/responses" }, { modelId: "p1/chat" }] }])
  const response = await proxyGatewayRequest(new Request("http://gateway/v1/chat/completions", {
    method: "POST", headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
    body: JSON.stringify({ model: "choices", n: 2, messages: [{ role: "user", content: "hello" }] }),
  }))
  expect(response.status).toBe(200)
  expect(mocks.reserveBudgetAdmission).toHaveBeenCalledTimes(1)
  expect(globalThis.fetch).toHaveBeenCalledTimes(1)
  const sent = JSON.parse(String((globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]?.[1]?.body))
  expect(sent).toMatchObject({ model: "chat", n: 2 })
  expect(mocks.createGatewayUsageEvent).toHaveBeenCalledTimes(1)
  expect(mocks.createGatewayUsageEvent.mock.calls[0]![0]).toMatchObject({ attemptIndex: 0, requestFinal: true })
})

for (const [path, terminal, payload] of [
  ["/v1/responses", "response.completed", { input: "hello" }],
  ["/v1/messages", "message_stop", { max_tokens: 16, messages: [{ role: "user", content: "hello" }] }],
] as const) {
  for (const finished of [true, false]) {
    test(path + " agrees with native accounting at Chat EOF after " + (finished ? "finish_reason" : "usage alone"), async () => {
      mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://provider.test/v1", protocol: "openai-chat", authType: "none", headers: {}, enabled: true }])
      mocks.listModels.mockResolvedValue([{ id: "m", providerId: "p", gatewayModelId: "p/model", name: "Model", upstreamModel: "upstream-chat", enabled: true }])
      const frames = chatUpstreamUsageStream().split("\n\n")
      const stream = [frames[0], frames[finished ? 1 : 2], ""].join("\n\n")
      spyOn(fetchTarget, "fetch").mockImplementation(mock(async () => new Response(stream, { headers: { "content-type": "text/event-stream" } })))
      const response = await proxyGatewayRequest(new Request("http://gateway" + path, {
        method: "POST", headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
        body: JSON.stringify({ model: "p/model", ...payload, stream: true }),
      }))
      const events = (await response.text()).split("\n").filter(line => line === "event: " + terminal)
      await drainBackgroundTasks()
      expect(events).toHaveLength(finished ? 1 : 0)
      expect(mocks.createGatewayUsageEvent.mock.calls.at(-1)?.[0]).toMatchObject({ status: finished ? 200 : 502, requestFinal: true })
    })
  }
}

for (const path of ["/v1/chat/completions", "/v1/messages"]) {
  test(path + " records native usage for each rejected Chat credential without estimates", async () => {
    mocks.listProviders.mockResolvedValue([{ id: "p", name: "Provider", prefix: "p", baseUrl: "https://provider.test/v1", protocol: "openai-chat", authType: "bearer", headers: {}, enabled: true }])
    mocks.listModels.mockResolvedValue([{ id: "m", providerId: "p", gatewayModelId: "p/model", name: "Model", upstreamModel: "upstream-chat", enabled: true }])
    mocks.listProviderApiKeys.mockResolvedValue(["a", "b"].map((id, index) => ({ id, name: id, providerId: "p", key: id, enabled: true, priority: index, createdAt: "2026-01-01T00:00:00.000Z" })))
    mocks.getBudgetRequestState.mockResolvedValue({ estimatedUsage: { input: 50, output: 10 }, estimatedCostMicros: 70 })
    let calls = 0
    const authorizations: string[] = []
    spyOn(fetchTarget, "fetch").mockImplementation(mock(async (_url, init) => {
      authorizations.push(new Headers(init?.headers).get("authorization") || "")
      if (++calls === 1) return Response.json({ error: { code: "invalid_api_key", message: "Incorrect API key provided" }, usage: { prompt_tokens: 4, completion_tokens: 1 } }, { status: 401 })
      return Response.json({ error: { message: "invalid request" }, usage: { prompt_tokens: 12, completion_tokens: 3 } }, { status: 400 })
    }))
    const response = await proxyGatewayRequest(new Request("http://gateway" + path, {
      method: "POST", headers: { authorization: "Bearer gateway-secret", "content-type": "application/json" },
      body: JSON.stringify({ model: "p/model", max_tokens: 16, messages: [{ role: "user", content: "hello" }] }),
    }))
    expect(response.status).toBe(400)
    expect(calls).toBe(2)
    expect(new Set(authorizations).size).toBe(2)
    const entries = mocks.createGatewayUsageEvent.mock.calls.map(([event]) => event)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ metrics: { input: 4, output: 1 }, status: 401, attemptIndex: 0, requestFinal: false })
    expect(entries[1]).toMatchObject({ metrics: { input: 12, output: 3 }, status: 400, attemptIndex: 1, requestFinal: true })
    for (const event of entries) {
      expect(event.assumedCostMicros).toBeUndefined()
      expect(event.estimatedUsage).toBeUndefined()
    }
  })
}
