import { afterEach, beforeEach, expect, test } from "bun:test"
import { DEFAULT_WORKSPACE_ID } from "@rawroute/platform/contracts/workspace"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { configurePlatformServer, createWorkspace, resetWorkspacesForTests } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { _resetMemoryBackend, upsertAlias, upsertCombo, upsertModel, upsertProvider, upsertProviderApiKey } from "../src/server/store"
import { resetModelSharesForTests, setModelShareTargets } from "../src/server/model-shares"
import { listUsageEvents, resetAnalyticsForTests } from "../src/server/analytics"
import { resumeGatewayExecutions } from "../src/server/gateway/admission"
import { RetryTraffic } from "../src/server/gateway/retry-traffic"
import { proxyGatewayRequestInWorkspace, setGatewayRetryOptionsForTests } from "../src/server/gateway/gateway"

const workspace = { id: DEFAULT_WORKSPACE_ID, storageMode: "scoped" as const }
const originalFetch = globalThis.fetch
const originalEnv = {
  NODE_ENV: process.env.NODE_ENV,
  STORAGE_BACKEND: process.env.STORAGE_BACKEND,
  SQLITE_PATH: process.env.SQLITE_PATH,
}
let providerSequence = 0

async function providerModel(name: string, options: { baseUrl?: string } = {}) {
  const slug = name.toLowerCase().replaceAll(" ", "-")
  const baseUrl = options.baseUrl || `https://${slug}.synthetic.invalid/v1`
  const provider = await upsertProvider({
    name,
    prefix: `retry${++providerSequence}`,
    baseUrl,
    protocol: "openai-chat",
    authType: "bearer",
    headers: {},
    enabled: true,
  })
  const credential = await upsertProviderApiKey(provider.id, { name: `${name} key`, key: `${slug}-synthetic-key`, enabled: true })
  const modelId = `${slug}/model`
  const model = await upsertModel(provider.id, { gatewayModelId: modelId, name, upstreamModel: modelId, enabled: true })
  return { provider, modelId, model, credential, host: new URL(baseUrl).hostname }
}

function chatResponse() {
  return Response.json({
    id: "chatcmpl-synthetic",
    object: "chat.completion",
    model: "synthetic/model",
    choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })
}

function overloadedResponse() {
  return Response.json({ error: { code: "overloaded_error", message: "The upstream is overloaded." } }, { status: 503 })
}

function request(target: { id: string; storageMode?: "scoped" }, model: string, marker: string) {
  return runInWorkspace(target, () => proxyGatewayRequestInWorkspace(new Request("http://rawroute.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: marker }] }),
  }), "/v1/chat/completions", { id: "synthetic-gateway-key" }))
}

function requestMarker(init?: RequestInit) {
  const body = init?.body
  const text = typeof body === "string" ? body : body instanceof Uint8Array ? new TextDecoder().decode(body) : ""
  const payload = JSON.parse(text) as { messages?: Array<{ content?: string }> }
  return payload.messages?.[0]?.content || "unexpected"
}

beforeEach(async () => {
  await closeLocalDatabase()
  Object.assign(process.env, { NODE_ENV: "test", STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  _resetMemoryBackend()
  resetAnalyticsForTests()
  configurePlatformServer({ identity: { initialize: () => {}, changed: () => {} }, participants: [] })
  await resetWorkspacesForTests()
  resetModelSharesForTests()
  resumeGatewayExecutions()
})

afterEach(async () => {
  setGatewayRetryOptionsForTests()
  globalThis.fetch = originalFetch
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resumeGatewayExecutions()
  await closeLocalDatabase()
  resetModelSharesForTests()
  await resetWorkspacesForTests()
  resetAnalyticsForTests()
  _resetMemoryBackend()
})

test("parallel overload storm admits every fresh request and bounds shared retry amplification", async () => {
  const unrelated = await runInWorkspace(workspace, () => createWorkspace("Unrelated healthy owner"))
  const direct = await runInWorkspace(workspace, () => providerModel("Storm direct"))
  const primary = await runInWorkspace(workspace, () => providerModel("Storm combo primary"))
  const fallback = await runInWorkspace(workspace, () => providerModel("Storm combo fallback"))
  await runInWorkspace(workspace, () => upsertCombo({
    combo: "storm-combo",
    name: "Storm combo",
    members: [{ modelId: primary.modelId }, { modelId: fallback.modelId }],
  }))
  const healthy = await runInWorkspace(unrelated, () => providerModel("Unrelated healthy"))

  const traffic = new RetryTraffic()
  let now = 0
  let overflow = false
  const waits: number[] = []
  setGatewayRetryOptionsForTests({
    traffic,
    now: () => now,
    random: () => 0,
    wait: async ms => {
      waits.push(ms)
      if (waits.length > 256) {
        overflow = true
        throw new Error("Simulated retry wait limit exceeded")
      }
      // Keep the simulated clock below the 10s token-refill boundary.
      now = Math.min(9_000, now + ms)
    },
  })

  const directMarkers = Array.from({ length: 30 }, (_, index) => `storm-direct-${index}`)
  const comboMarkers = Array.from({ length: 2 }, (_, index) => `storm-combo-${index}`)
  let releaseFirstDirect = () => {}
  const firstDirectGate = new Promise<void>(resolve => { releaseFirstDirect = resolve })
  let releaseOtherDirect = () => {}
  const otherDirectGate = new Promise<void>(resolve => { releaseOtherDirect = resolve })

  const dispatches: Array<{ marker: string; target: string }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const host = new URL(String(input)).hostname
    const marker = requestMarker(init)
    dispatches.push({ marker, target: host })
    if (host === healthy.host) return chatResponse()
    if (host === direct.host) await (marker === directMarkers[0] ? firstDirectGate : otherDirectGate)
    return overloadedResponse()
  }) as unknown as typeof fetch

  const comboRequests = comboMarkers.map(marker => request(workspace, "storm-combo", marker))
  const directRequests = directMarkers.map(marker => request(workspace, direct.modelId, marker))
  const healthyRequest = request(unrelated, healthy.modelId, "healthy")

  const comboResponses = await Promise.all(comboRequests)
  releaseFirstDirect()
  const firstDirect = await directRequests[0]!
  releaseOtherDirect()
  const remainingDirect = await Promise.all(directRequests.slice(1))
  const healthyResponse = await healthyRequest

  const stormResponses = [...comboResponses, firstDirect, ...remainingDirect]
  expect(stormResponses.every(response => response.status === 503)).toBe(true)
  expect(healthyResponse.status).toBe(200)

  const stormDispatches = dispatches.filter(call => call.marker !== "healthy")
  expect(dispatches.filter(call => call.marker === "healthy")).toEqual([{ marker: "healthy", target: healthy.host }])
  const byRequest = new Map<string, Array<{ marker: string; target: string }>>()
  for (const call of stormDispatches) {
    const calls = byRequest.get(call.marker) || []
    calls.push(call)
    byRequest.set(call.marker, calls)
  }
  const stormMarkers = [...comboMarkers, ...directMarkers]
  expect(byRequest.size).toBe(32)
  for (const marker of stormMarkers) expect(byRequest.get(marker)?.length || 0).toBeGreaterThanOrEqual(1)

  const additional = stormMarkers.reduce((sum, marker) => sum + byRequest.get(marker)!.length - 1, 0)
  expect(additional).toBeLessThanOrEqual(10 + Math.floor(32 / 10))
  expect(byRequest.get(directMarkers[0]!)!.length).toBe(2)
  for (const marker of comboMarkers) {
    const calls = byRequest.get(marker)!
    expect(calls.some(call => call.target === fallback.host)).toBe(true)
    expect(calls.length).toBe(3)
  }
  for (const calls of byRequest.values()) {
    expect(calls.length).toBeLessThanOrEqual(3)
    const perTarget = new Map<string, number>()
    for (const call of calls) perTarget.set(call.target, (perTarget.get(call.target) || 0) + 1)
    expect([...perTarget.values()].every(count => count <= 2)).toBe(true)
  }
  expect(waits.length).toBeGreaterThan(0)
  expect(overflow).toBe(false)
  expect(now).toBeLessThan(10_000)

  const events = await runInWorkspace(workspace, () => listUsageEvents())
  expect(events).toHaveLength(stormDispatches.length)
  const eventGroups = new Map<string, typeof events>()
  for (const event of events) {
    expect(typeof event.requestId).toBe("string")
    expect(event.requestId!.length).toBeGreaterThan(0)
    expect(Number.isInteger(event.attemptIndex)).toBe(true)
    expect(typeof event.requestFinal).toBe("boolean")
    const group = eventGroups.get(event.requestId!) || []
    group.push(event)
    eventGroups.set(event.requestId!, group)
  }
  expect(eventGroups.size).toBe(32)
  for (const group of eventGroups.values()) {
    const indexes = group.map(event => event.attemptIndex!).sort((left, right) => left - right)
    expect(indexes).toEqual(indexes.map((_, index) => index))
    expect(group.filter(event => event.requestFinal)).toHaveLength(1)
    expect(group.find(event => event.requestFinal)!.attemptIndex).toBe(indexes.at(-1))
  }
  expect([...eventGroups.values()].map(group => group.length).sort((left, right) => left - right))
    .toEqual([...byRequest.values()].map(calls => calls.length).sort((left, right) => left - right))
})

test("consumers share the owner's mandatory Retry-After hold and a successful probe resets it", async () => {
  const [owner, consumerA, consumerB, distinctOwner] = await runInWorkspace(workspace, () => Promise.all([
    createWorkspace("Shared retry owner"),
    createWorkspace("Shared retry consumer A"),
    createWorkspace("Shared retry consumer B"),
    createWorkspace("Distinct retry owner"),
  ]))
  const shared = await runInWorkspace(owner, () => providerModel("Shared retry model"))
  const [shareA, shareB] = await runInWorkspace(owner, () => setModelShareTargets(shared.model.id, [consumerA.id, consumerB.id]))
  await runInWorkspace(consumerA, () => upsertAlias({ alias: "shared-model", name: "Shared model", targetModelId: shared.modelId, sharedModelId: shareA!.id }))
  await runInWorkspace(consumerB, () => upsertAlias({ alias: "shared-model", name: "Shared model", targetModelId: shared.modelId, sharedModelId: shareB!.id }))
  const local = await runInWorkspace(consumerA, () => providerModel("Consumer local", { baseUrl: shared.provider.baseUrl }))
  const other = await runInWorkspace(distinctOwner, () => providerModel("Distinct owner model", { baseUrl: shared.provider.baseUrl }))
  expect(local.host).toBe(shared.host)
  expect(other.host).toBe(shared.host)

  const traffic = new RetryTraffic()
  let now = 0
  const waits: number[] = []
  setGatewayRetryOptionsForTests({
    traffic,
    now: () => now,
    random: () => 0,
    wait: async ms => {
      waits.push(ms)
      now += ms
    },
  })

  const calls: Array<{ host: string; authorization: string }> = []
  let sharedCalls = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const host = new URL(String(input)).hostname
    const authorization = new Headers(init?.headers).get("authorization") || ""
    calls.push({ host, authorization })
    if (host === shared.host && authorization === `Bearer ${shared.credential.key}`) {
      sharedCalls++
      if (sharedCalls !== 4) {
        return Response.json({ error: { code: "rate_limit_exceeded", message: "Rate limit exceeded" } }, {
          status: 429,
          headers: { "retry-after": "3600" },
        })
      }
      return chatResponse()
    }
    if (host === shared.host && (authorization === `Bearer ${local.credential.key}` || authorization === `Bearer ${other.credential.key}`)) {
      return chatResponse()
    }
    throw new Error(`Unexpected upstream request to ${host}.`)
  }) as unknown as typeof fetch

  const limited = await request(consumerA, "shared-model", "shared-limited")
  expect(limited.status).toBe(429)
  expect(limited.headers.get("retry-after")).toBe("3600")
  expect(await limited.json()).toMatchObject({ error: { code: "rate_limit_exceeded" } })
  expect(sharedCalls).toBe(1)
  expect(waits).toEqual([])
  expect(now).toBe(0)
  expect(await runInWorkspace(owner, () => listUsageEvents())).toHaveLength(1)

  now = 10_000
  const blocked = await request(consumerB, "shared-model", "shared-blocked")
  expect(blocked.status).toBe(429)
  expect(blocked.headers.get("retry-after")).toBe("3590")
  expect(sharedCalls).toBe(1)
  expect(waits).toEqual([])
  expect(await runInWorkspace(owner, () => listUsageEvents())).toHaveLength(1)
  expect(await runInWorkspace(consumerB, () => listUsageEvents())).toHaveLength(0)

  const localResponse = await request(consumerA, local.modelId, "consumer-local")
  expect(localResponse.status).toBe(200)
  const otherResponse = await request(distinctOwner, other.modelId, "other-owner")
  expect(otherResponse.status).toBe(200)
  expect(calls.filter(call => call.authorization === `Bearer ${local.credential.key}`)).toHaveLength(1)
  expect(calls.filter(call => call.authorization === `Bearer ${other.credential.key}`)).toHaveLength(1)

  now = 3_600_000
  const second = await request(consumerB, "shared-model", "shared-second")
  expect(second.headers.get("retry-after")).toBe("3600")
  now = 7_199_999
  const remaining = await request(consumerA, "shared-model", "shared-remaining")
  expect(remaining.headers.get("retry-after")).toBe("1")
  expect(sharedCalls).toBe(2)
  now = 7_200_000
  const third = await request(consumerA, "shared-model", "shared-third")
  expect(third.headers.get("retry-after")).toBe("3600")
  now = 10_799_999
  const lastSecond = await request(consumerB, "shared-model", "shared-last-second")
  expect(lastSecond.headers.get("retry-after")).toBe("1")
  expect(sharedCalls).toBe(3)
  now = 10_800_000
  const admitted = await request(consumerB, "shared-model", "shared-admitted")
  expect(admitted.status).toBe(200)
  const fresh = await request(consumerA, "shared-model", "shared-reset")
  expect(fresh.headers.get("retry-after")).toBe("3600")
  expect(sharedCalls).toBe(5)
  expect(waits).toEqual([])
  expect(await runInWorkspace(owner, () => listUsageEvents())).toHaveLength(5)
  const consumerBEvents = await runInWorkspace(consumerB, () => listUsageEvents())
  expect(consumerBEvents.map(event => event.status).sort()).toEqual([200, 429])
  expect(consumerBEvents.every(event => event.requestFinal)).toBe(true)
})
