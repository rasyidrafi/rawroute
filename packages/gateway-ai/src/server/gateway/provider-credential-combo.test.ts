import { afterEach, beforeEach, expect, test } from "bun:test"
import { DEFAULT_WORKSPACE_ID } from "@rawroute/platform/contracts/workspace"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { configurePlatformServer, createWorkspace, resetWorkspacesForTests } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { _resetMemoryBackend, deleteProviderApiKey, listProviderApiKeys, upsertAlias, upsertCombo, upsertModel, upsertProvider, upsertProviderApiKey } from "../store"
import { resetModelSharesForTests, setModelShareTargets } from "../model-shares"
import { normalizeRoutingFailure, proxyGatewayRequestInWorkspace, setGatewayRetryOptionsForTests, testComboMemberPolicy } from "./gateway"
import { RetryTraffic } from "./retry-traffic"
import { resumeGatewayExecutions } from "./admission"
import { providerCredentialScheduler } from "./provider-credential-scheduler"
import { listUsageEvents, resetAnalyticsForTests } from "../analytics"
import { saveModelEditor } from "../model-configurations"

const workspace = { id: DEFAULT_WORKSPACE_ID, storageMode: "scoped" as const }
const originalFetch = globalThis.fetch
let providerSequence = 0

async function providerModel(name: string, limits: { rpmLimit?: number; maxConcurrency?: number } = {}) {
  const provider = await upsertProvider({
    name,
    prefix: `combo${++providerSequence}`,
    baseUrl: `https://${name.toLowerCase().replaceAll(" ", "-")}.synthetic.invalid/v1`,
    protocol: "openai-chat",
    authType: "bearer",
    headers: {},
    enabled: true,
  })
  const credential = await upsertProviderApiKey(provider.id, { name: `${name} key`, key: `${name}-synthetic-key`, enabled: true, ...limits })
  const modelId = `${name.toLowerCase().replaceAll(" ", "-")}/model`
  const model = await upsertModel(provider.id, { gatewayModelId: modelId, name, upstreamModel: modelId, enabled: true })
  return { provider, modelId, model, credential }
}

async function comboRequest(model: string, options: { sessionId?: string; content?: string } = {}) {
  const headers = new Headers({ "content-type": "application/json" })
  if (options.sessionId !== undefined) headers.set("session-id", options.sessionId)
  return runInWorkspace(workspace, () => proxyGatewayRequestInWorkspace(new Request("http://rawroute.test/v1/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify({ model, messages: [{ role: "user", content: options.content ?? "hello" }] }),
  }), "/v1/chat/completions", { id: "synthetic-gateway-key" }))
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

beforeEach(async () => {
  await closeLocalDatabase()
  Object.assign(process.env, { NODE_ENV: "test", STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  _resetMemoryBackend()
  resetAnalyticsForTests()
  configurePlatformServer({ identity: { initialize: () => {}, changed: () => {} }, participants: [] })
  await resetWorkspacesForTests()
  resetModelSharesForTests()
  resumeGatewayExecutions()
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic() })
})

afterEach(async () => {
  setGatewayRetryOptionsForTests()
  globalThis.fetch = originalFetch
  resumeGatewayExecutions()
  await closeLocalDatabase()
  resetModelSharesForTests()
  await resetWorkspacesForTests()
  _resetMemoryBackend()
})

function instantRetries() {
  let now = 0
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async ms => { now += ms } })
}

test("tries alternate credentials and combo members before repeating a failed target", async () => {
  await runInWorkspace(workspace, async () => {
    const first = await providerModel("Retry first")
    await upsertProviderApiKey(first.provider.id, { name: "Second key", key: "second-synthetic-key", enabled: true })
    const second = await providerModel("Retry second")
    await upsertCombo({ combo: "retry-combo", name: "Retry", members: [{ modelId: first.modelId }, { modelId: second.modelId }] })
  })
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`)
    return calls.length < 3
      ? Response.json({ error: { code: "invalid_api_key", message: "Incorrect API key provided" } }, { status: 401 })
      : chatResponse()
  }) as unknown as typeof fetch
  const response = await comboRequest("retry-combo")
  expect(response.status).toBe(200)
  expect(calls).toHaveLength(3)
  expect(calls[0]).toContain("retry-first.synthetic.invalid")
  expect(calls[1]).toContain("retry-first.synthetic.invalid")
  expect(calls[0]).not.toBe(calls[1])
  expect(calls[2]).toContain("retry-second.synthetic.invalid")
})

test("large identified turns switch immediately and prefer the successful combo member", async () => {
  const { primary, backup, comboId } = await runInWorkspace(workspace, async () => {
    const primary = await providerModel("Adaptive primary")
    const backup = await providerModel("Adaptive backup")
    const combo = await upsertCombo({ combo: "adaptive-affinity", name: "Adaptive affinity", members: [{ modelId: primary.modelId }, { modelId: backup.modelId }] })
    return { primary, backup, comboId: combo.id }
  })
  let now = 0
  let waits = 0
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async ms => { waits++; now += ms } })
  const calls: string[] = []
  let primaryRateLimited = true
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const host = new URL(String(input)).hostname
    calls.push(host)
    if (host === new URL(primary.provider.baseUrl).hostname && primaryRateLimited) {
      primaryRateLimited = false
      return Response.json({ error: { type: "rate_limit_error", message: "Rate limit exceeded." } }, { status: 429, headers: { "retry-after": "3600" } })
    }
    return chatResponse()
  }) as unknown as typeof fetch

  const largeContent = "x".repeat(320_000)
  expect((await comboRequest("adaptive-affinity", { sessionId: "stable-session", content: largeContent })).status).toBe(200)
  expect(calls).toEqual([new URL(primary.provider.baseUrl).hostname, new URL(backup.provider.baseUrl).hostname])
  expect(waits).toBe(0)

  calls.length = 0
  expect((await comboRequest("adaptive-affinity", { sessionId: "stable-session", content: largeContent })).status).toBe(200)
  expect(calls).toEqual([new URL(backup.provider.baseUrl).hostname])

  await runInWorkspace(workspace, () => upsertCombo({
    originalId: comboId,
    combo: "adaptive-affinity",
    name: "Adaptive affinity",
    members: [{ modelId: primary.modelId }, { modelId: backup.modelId, customPayload: { temperature: 0.2 } }],
  }))
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async ms => { waits++; now += ms } })
  calls.length = 0
  expect((await comboRequest("adaptive-affinity", { sessionId: "stable-session", content: largeContent })).status).toBe(200)
  expect(calls[0]).toBe(new URL(primary.provider.baseUrl).hostname)

  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async ms => { waits++; now += ms } })
  calls.length = 0
  expect((await comboRequest("adaptive-affinity", { sessionId: "other-session", content: largeContent })).status).toBe(200)
  expect(calls[0]).toBe(new URL(primary.provider.baseUrl).hostname)
  calls.length = 0
  expect((await comboRequest("adaptive-affinity", { content: largeContent })).status).toBe(200)
  expect(calls[0]).toBe(new URL(primary.provider.baseUrl).hostname)
})

test("does not install a preference when combo members fail", async () => {
  const { primary, backup } = await runInWorkspace(workspace, async () => {
    const primary = await providerModel("Failed affinity primary")
    const backup = await providerModel("Failed affinity backup")
    await upsertCombo({ combo: "failed-affinity", name: "Failed affinity", members: [{ modelId: primary.modelId }, { modelId: backup.modelId }] })
    return { primary, backup }
  })
  let now = 0
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async ms => { now += ms } })
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const host = new URL(String(input)).hostname
    calls.push(host)
    if (host === new URL(primary.provider.baseUrl).hostname) {
      return Response.json({ error: { type: "rate_limit_error", message: "Rate limit exceeded." } }, { status: 429, headers: { "retry-after": "3600" } })
    }
    return Response.json({ error: { code: "invalid_api_key", message: "Incorrect API key provided." } }, { status: 401 })
  }) as unknown as typeof fetch
  const largeContent = "x".repeat(320_000)
  const failed = await comboRequest("failed-affinity", { sessionId: "failed-session", content: largeContent })
  expect(failed.ok).toBe(false)
  expect(calls).toEqual([new URL(primary.provider.baseUrl).hostname, new URL(backup.provider.baseUrl).hostname])

  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async ms => { now += ms } })
  calls.length = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(new URL(String(input)).hostname)
    return chatResponse()
  }) as unknown as typeof fetch
  expect((await comboRequest("failed-affinity", { sessionId: "failed-session", content: largeContent })).status).toBe(200)
  expect(calls[0]).toBe(new URL(primary.provider.baseUrl).hostname)
})

test("does not install combo affinity for an error or incomplete JSON response", async () => {
  const cases = [
    { name: "error", payload: { error: { message: "provider did not complete" } } },
    { name: "incomplete", payload: { status: "incomplete", output: [{ id: "partial-item" }] } },
  ]
  const largeContent = "x".repeat(320_000)
  for (const entry of cases) {
    const { primary, backup, combo } = await runInWorkspace(workspace, async () => {
      const primary = await providerModel(`Invalid JSON primary ${entry.name}`)
      const backup = await providerModel(`Invalid JSON backup ${entry.name}`)
      const combo = `invalid-json-${entry.name}`
      await upsertCombo({ combo, name: combo, members: [{ modelId: primary.modelId }, { modelId: backup.modelId }] })
      return { primary, backup, combo }
    })
    const calls: string[] = []
    let primaryRejected = false
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const host = new URL(String(input)).hostname
      calls.push(host)
      if (host === new URL(primary.provider.baseUrl).hostname && !primaryRejected) {
        primaryRejected = true
        return Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429, headers: { "retry-after": "3600" } })
      }
      if (host === new URL(backup.provider.baseUrl).hostname) return Response.json(entry.payload)
      return chatResponse()
    }) as unknown as typeof fetch

    const options = { sessionId: `invalid-json-session-${entry.name}`, content: largeContent }
    expect((await comboRequest(combo, options)).status).toBe(200)
    setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => 0, random: () => 0, wait: async () => undefined })
    expect((await comboRequest(combo, options)).status).toBe(200)
    expect(calls).toEqual([
      new URL(primary.provider.baseUrl).hostname,
      new URL(backup.provider.baseUrl).hostname,
      new URL(primary.provider.baseUrl).hostname,
    ])
  }
})

test("promotes the next completed member when the preferred member and earlier member cool down", async () => {
  const { primary, preferred, fallback } = await runInWorkspace(workspace, async () => {
    const primary = await providerModel("Promotion primary")
    const preferred = await providerModel("Promotion preferred")
    const fallback = await providerModel("Promotion fallback")
    await upsertCombo({ combo: "promotion-affinity", name: "Promotion affinity", members: [{ modelId: primary.modelId }, { modelId: preferred.modelId }, { modelId: fallback.modelId }] })
    await upsertCombo({ combo: "cool-preferred", name: "Cool preferred", members: [{ modelId: preferred.modelId }, { modelId: fallback.modelId }] })
    return { primary, preferred, fallback }
  })
  let now = 0
  let waits = 0
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async ms => { waits++; now += ms } })
  const hosts: string[] = []
  let primaryCalls = 0
  let preferredCalls = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const host = new URL(String(input)).hostname
    hosts.push(host)
    if (host === new URL(primary.provider.baseUrl).hostname && ++primaryCalls === 1) {
      return Response.json({ error: { type: "rate_limit_error", message: "Rate limit exceeded." } }, { status: 429, headers: { "retry-after": "3600" } })
    }
    if (host === new URL(preferred.provider.baseUrl).hostname && ++preferredCalls === 2) {
      return Response.json({ error: { type: "rate_limit_error", message: "Rate limit exceeded." } }, { status: 429, headers: { "retry-after": "3600" } })
    }
    return chatResponse()
  }) as unknown as typeof fetch

  const largeContent = "x".repeat(320_000)
  expect((await comboRequest("promotion-affinity", { sessionId: "promotion-session", content: largeContent })).status).toBe(200)
  expect(hosts).toEqual([new URL(primary.provider.baseUrl).hostname, new URL(preferred.provider.baseUrl).hostname])
  hosts.length = 0
  expect((await comboRequest("cool-preferred", { content: largeContent })).status).toBe(200)
  expect(hosts).toEqual([new URL(preferred.provider.baseUrl).hostname, new URL(fallback.provider.baseUrl).hostname])
  hosts.length = 0
  expect((await comboRequest("promotion-affinity", { sessionId: "promotion-session", content: largeContent })).status).toBe(200)
  expect(hosts).toEqual([new URL(fallback.provider.baseUrl).hostname])
  hosts.length = 0
  expect((await comboRequest("promotion-affinity", { sessionId: "promotion-session", content: largeContent })).status).toBe(200)
  expect(hosts).toEqual([new URL(fallback.provider.baseUrl).hostname])
  expect(waits).toBe(0)
})

test("resolved defaults are isolated per fallback attempt and combo policy wins", async () => {
  await runInWorkspace(workspace, async () => {
    const first = await providerModel("Defaults first")
    const second = await providerModel("Defaults second")
    await saveModelEditor(first.provider.id, first.model.id, {}, { requestDefaults: { payload: { temperature: 0.2, first_only: true, $transforms: [{ op: "set", path: "attempt_label", value: "first" }] }, reasoning: { mode: "override", effort: "high" } } })
    await saveModelEditor(second.provider.id, second.model.id, {}, { requestDefaults: { payload: { temperature: 0.8, second_only: true }, reasoning: { mode: "override", effort: "low" } } })
    await upsertCombo({ combo: "defaults-combo", name: "Defaults", members: [{ modelId: first.modelId }, { modelId: second.modelId, reasoning: { mode: "provider-default" }, customPayload: { temperature: 0.4, $transforms: [{ op: "set", path: "attempt_label", value: "second" }] } }] })
  })
  const bodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    return bodies.length === 1 ? Response.json({ error: { message: "unavailable" } }, { status: 503, headers: { "retry-after": "3600", "x-rawroute-combo-terminal": "1" } }) : chatResponse()
  }) as unknown as typeof fetch
  expect((await comboRequest("defaults-combo")).status).toBe(200)
  expect(bodies).toHaveLength(2)
  expect(bodies[0]).toMatchObject({ temperature: 0.2, first_only: true, reasoning_effort: "high" })
  expect(bodies[1]).toMatchObject({ temperature: 0.4, second_only: true })
  expect(bodies.map(body => body.attempt_label)).toEqual(["first", "second"])
  for (const body of bodies) expect(body).not.toHaveProperty("$transforms")
  expect(bodies[1]!.first_only).toBeUndefined()
  expect(bodies[1]!.reasoning_effort).toBe("low")
})

test("direct, alias, shared and member probe requests use saved owner defaults", async () => {
  const [owner, recipient] = await runInWorkspace(workspace, () => Promise.all([createWorkspace("Defaults owner"), createWorkspace("Defaults recipient")]))
  const target = await runInWorkspace(owner, async () => {
    const model = await providerModel("Defaults owner provider")
    await saveModelEditor(model.provider.id, model.model.id, {}, { requestDefaults: { payload: { temperature: 0.3 } } })
    await upsertAlias({ alias: "defaults-alias", name: "Defaults alias", targetModelId: model.modelId, transforms: [{ op: "set", path: "alias_only", value: true }] })
    return model
  })
  const [share] = await runInWorkspace(owner, () => setModelShareTargets(target.model.id, [recipient.id]))
  await runInWorkspace(recipient, () => upsertAlias({ alias: "shared-defaults", name: "Shared defaults", targetModelId: target.modelId, sharedModelId: share!.id }))
  const bodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return chatResponse() }) as unknown as typeof fetch
  const request = (model: string) => proxyGatewayRequestInWorkspace(new Request("http://rawroute.test/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] }) }), "/v1/chat/completions", { id: "synthetic-key" })
  expect((await runInWorkspace(owner, () => request(target.modelId))).status).toBe(200)
  expect((await runInWorkspace(owner, () => request("defaults-alias"))).status).toBe(200)
  expect((await runInWorkspace(recipient, () => request("shared-defaults"))).status).toBe(200)
  expect((await runInWorkspace(owner, () => testComboMemberPolicy({ modelId: target.modelId, customPayload: { top_p: 0.5 } }))).status).toBe("verified")
  expect(bodies.map(body => body.temperature)).toEqual([0.3, 0.3, 0.3, 0.3])
  expect(bodies.map(body => body.alias_only)).toEqual([undefined, true, undefined, undefined])
  expect(bodies[3]!.top_p).toBe(0.5)
  expect((await runInWorkspace(owner,()=>testComboMemberPolicy({modelId:target.modelId,reasoning:{mode:"override",effort:"custom"},serviceTier:"flex",customPayload:{temperature:0.7}},true))).status).toBe("verified")
  expect(bodies[4]).toMatchObject({temperature:0.7,reasoning_effort:"custom",service_tier:"flex"})
  expect((await runInWorkspace(owner,()=>request(target.modelId))).status).toBe(200)
  expect(bodies[5]!.temperature).toBe(0.3)
  for (const tier of ["inherit", "provider-default"]) {
    expect((await runInWorkspace(recipient, () => testComboMemberPolicy({ modelId: target.modelId, sharedModelId: share!.id, serviceTier: `tier:${tier}` }))).status).toBe("verified")
    expect(bodies.at(-1)!.service_tier).toBe(tier)
    expect((await runInWorkspace(owner, () => testComboMemberPolicy({ modelId: target.modelId, serviceTier: `tier:${tier}` }, true))).status).toBe("verified")
    expect(bodies.at(-1)!.service_tier).toBe(tier)
  }
})

test("classifies original provider failures before conversion and tries combo alternatives", async () => {
  await runInWorkspace(workspace, async () => {
    const first = await providerModel("Classified retry first")
    await upsertProviderApiKey(first.provider.id, { name: "Quota key", key: "quota-synthetic-key", enabled: true })
    const second = await providerModel("Classified retry second")
    await upsertCombo({ combo: "classified-retry-combo", name: "Classified retry", members: [{ modelId: first.modelId }, { modelId: second.modelId }] })
  })
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`)
    if (calls.length === 1) return Response.json({ error: { code: "rate_limit_exceeded", message: "Per-minute usage limit reached. Retry in 1 second." } }, { status: 429 })
    if (calls.length === 2) return Response.json({ error: { type: "insufficient_quota" } }, { status: 429 })
    return chatResponse()
  }) as unknown as typeof fetch
  const response = await comboRequest("classified-retry-combo")
  expect(response.status).toBe(200)
  expect(calls).toHaveLength(3)
  expect(calls[0]).toContain("classified-retry-first.synthetic.invalid")
  expect(calls[1]).toContain("classified-retry-second.synthetic.invalid")
  expect(calls[2]).toContain("classified-retry-first.synthetic.invalid")
  expect(calls[2]).toBe(calls[0])
})

test("preserves a cross-protocol quota failure when no alternative succeeds", async () => {
  instantRetries()
  const model = await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({ name: "Anthropic quota", prefix: "anthropic-quota", baseUrl: "https://quota.synthetic.invalid", protocol: "anthropic-messages", authType: "bearer", headers: {}, enabled: true })
    await upsertProviderApiKey(provider.id, { name: "key", key: "synthetic-key", enabled: true })
    await upsertModel(provider.id, { gatewayModelId: "quota/model", name: "Quota", upstreamModel: "quota-model", enabled: true })
    await upsertCombo({ combo: "quota-combo", name: "Quota", members: [{ modelId: "quota/model" }] })
    return "quota-combo"
  })
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return Response.json({ error: { type: "billing_error", message: "See billing", details: { error_code: "usage_limit_reached" } } }, { status: 429 })
  }) as unknown as typeof fetch
  const response = await comboRequest(model)
  expect(response.status).toBe(429)
  expect(calls).toBe(1)
  expect(await response.json()).toMatchObject({ error: { message: "See billing" } })
})

test("does not retry a single target after a permanent 403", async () => {
  const target = await runInWorkspace(workspace, () => providerModel("Retry single"))
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return Response.json({ error: { message: "permission denied" } }, { status: 403 })
  }) as unknown as typeof fetch
  const response = await comboRequest(target.modelId)
  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({ error: { message: "permission denied" } })
  expect(calls).toBe(1)
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  expect(events.filter(event => event.requestedModel === target.modelId).map(event => ({ final: event.requestFinal, status: event.status }))).toEqual([{ final: true, status: 403 }])
})

for (const combo of [false, true]) test(`${combo ? "combo" : "direct"} settles when its only credential is removed during backoff`, async () => {
  const target = await runInWorkspace(workspace, async () => {
    const target = await providerModel("Removed credential")
    if (combo) await upsertCombo({ combo: "removed-combo", name: "Removed", members: [{ modelId: target.modelId }] })
    return target
  })
  let now = 0
  let waits = 0
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async ms => {
    if (++waits === 1) await runInWorkspace(workspace, () => deleteProviderApiKey(target.provider.id, target.credential.id))
    now += ms
  } })
  let calls = 0
  globalThis.fetch = (async () => { calls++; return Response.json({ error: { message: "unavailable" } }, { status: 503 }) }) as unknown as typeof fetch
  const model = combo ? "removed-combo" : target.modelId
  const response = await comboRequest(model)
  expect(response.status).toBe(503)
  expect(await response.json()).toMatchObject({ error: { message: "unavailable" } })
  expect(calls).toBe(1)
  expect(waits).toBe(1)
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  expect(events.filter(event => event.requestedModel === model).map(event => ({ final: event.requestFinal, status: event.status }))).toEqual([{ final: true, status: 503 }])
})

test("combo retires a removed target while another member remains concurrency blocked", async () => {
  const { first, second } = await runInWorkspace(workspace, async () => {
    const first = await providerModel("Removed primary")
    const second = await providerModel("Blocked fallback", { maxConcurrency: 1 })
    await upsertCombo({ combo: "removed-and-blocked", name: "Removed and blocked", members: [{ modelId: first.modelId }, { modelId: second.modelId }] })
    return { first, second }
  })
  const lease = providerCredentialScheduler.acquire({ ownerWorkspaceId: workspace.id, providerId: second.provider.id, credentials: [second.credential] })
  expect(lease.ok).toBe(true)
  if (!lease.ok) throw new Error("Expected a held concurrency slot.")
  lease.markDispatched()
  let now = 0
  const waits: number[] = []
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async ms => {
    waits.push(ms)
    if (waits.length === 1) await runInWorkspace(workspace, () => deleteProviderApiKey(first.provider.id, first.credential.id))
    now += ms
  } })
  let calls = 0
  globalThis.fetch = (async () => { calls++; return Response.json({ error: { message: "unavailable" } }, { status: 503 }) }) as unknown as typeof fetch
  try {
    const response = await comboRequest("removed-and-blocked")
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { message: "unavailable" } })
    expect(calls).toBe(1)
    expect(waits).toEqual([250, 250, 500, 1000])
    const events = await runInWorkspace(workspace, () => listUsageEvents())
    expect(events.filter(event => event.requestedModel === "removed-and-blocked").map(event => ({ final: event.requestFinal, status: event.status }))).toEqual([{ final: true, status: 503 }])
  } finally { lease.release() }
})

for (const combo of [false, true]) for (const afterFailure of [false, true]) test(`${combo ? "combo" : "direct"} settles a cancelled dispatched fetch${afterFailure ? " after a failure" : ""}`, async () => {
  instantRetries()
  const target = await runInWorkspace(workspace, async () => {
    const target = await providerModel("Cancelled fetch")
    if (combo) await upsertCombo({ combo: "cancelled-combo", name: "Cancelled", members: [{ modelId: target.modelId }] })
    return target
  })
  const controller = new AbortController()
  let started!: () => void
  const pendingFetch = new Promise<void>(resolve => { started = resolve })
  let calls = 0
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls++
    if (afterFailure && calls === 1) return Response.json({ error: { message: "unavailable" } }, { status: 503 })
    started()
    return await new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true }))
  }) as typeof fetch
  const model = combo ? "cancelled-combo" : target.modelId
  const request = runInWorkspace(workspace, () => proxyGatewayRequestInWorkspace(new Request("http://rawroute.test/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" }, signal: controller.signal,
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] }),
  }), "/v1/chat/completions", { id: "synthetic-gateway-key" }))
  await pendingFetch
  controller.abort()
  await expect(request).rejects.toThrow()
  expect(calls).toBe(afterFailure ? 2 : 1)
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  expect(events.filter(event => event.requestedModel === model).sort((a, b) => (a.attemptIndex ?? 0) - (b.attemptIndex ?? 0)).map(event => ({ final: event.requestFinal, status: event.status }))).toEqual(afterFailure ? [{ final: false, status: 503 }, { final: true, status: 502 }] : [{ final: true, status: 502 }])
})

test("marks an exhausted combo as failed and bounds same-target dispatches", async () => {
  instantRetries()
  await runInWorkspace(workspace, async () => {
    const target = await providerModel("Retry exhausted")
    await upsertCombo({ combo: "retry-exhausted", name: "Retry", members: [{ modelId: target.modelId }] })
  })
  let calls = 0
  globalThis.fetch = (async () => { calls++; return Response.json({ error: { message: "unavailable" } }, { status: 503 }) }) as unknown as typeof fetch
  const response = await comboRequest("retry-exhausted")
  expect(response.status).toBe(503)
  expect(calls).toBe(2)
  expect(await response.json()).toMatchObject({ error: { message: "unavailable" } })
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  expect(events.filter(event => event.requestedModel === "retry-exhausted").map(event => event.requestFinal)).toEqual([false, true])
}, 15_000)

test("retries a pinned Responses continuation only on its original credential", async () => {
  const target = await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({ name: "Pinned", prefix: "pinned", baseUrl: "https://pinned.synthetic.invalid", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true })
    await upsertProviderApiKey(provider.id, { name: "one", key: "pinned-one", enabled: true })
    await upsertProviderApiKey(provider.id, { name: "two", key: "pinned-two", enabled: true })
    await upsertModel(provider.id, { gatewayModelId: "pinned/model", name: "Pinned", upstreamModel: "pinned/model", enabled: true })
    return "pinned/model"
  })
  const calls: string[] = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Headers(init?.headers).get("authorization") || "")
    if (calls.length === 2) return Response.json({ error: { code: "overloaded_error", message: "Overloaded" } }, { status: 503 })
    return Response.json({ id: calls.length === 1 ? "pinned-response" : "pinned-next", output: [] })
  }) as unknown as typeof fetch
  const send = (payload: Record<string, unknown>) => runInWorkspace(workspace, () => proxyGatewayRequestInWorkspace(new Request("http://rawroute.test/v1/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: target, ...payload }) }), "/v1/responses", { id: "pinned-gateway-key" }))
  expect((await send({ input: "hello" })).status).toBe(200)
  expect((await send({ previous_response_id: "pinned-response", input: "continue" })).status).toBe(200)
  expect(calls).toHaveLength(3)
  expect(new Set(calls).size).toBe(1)
})

test("records a completed upstream failure when the client cancels during backoff", async () => {
  const target = await runInWorkspace(workspace, () => providerModel("Retry cancelled"))
  const controller = new AbortController()
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    setTimeout(() => controller.abort(), 10)
    return Response.json({ error: { message: "unavailable" } }, { status: 503, headers: { "retry-after": "2" } })
  }) as unknown as typeof fetch
  const request = new Request("http://rawroute.test/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: target.modelId, messages: [{ role: "user", content: "hello" }] }), signal: controller.signal })
  await expect(runInWorkspace(workspace, () => proxyGatewayRequestInWorkspace(request, "/v1/chat/completions", { id: "synthetic-gateway-key" }))).rejects.toBeDefined()
  expect(calls).toBe(1)
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  expect(events.filter(event => event.requestedModel === target.modelId).map(event => event.requestFinal)).toEqual([true])
})

test("records both attempts when cancellation interrupts the next dispatch", async () => {
  const target = await runInWorkspace(workspace, () => providerModel("Retry interrupted"))
  const controller = new AbortController()
  let calls = 0
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (++calls === 1) return Response.json({ error: { message: "unavailable" } }, { status: 503 })
    controller.abort()
    throw init?.signal?.reason
  }) as unknown as typeof fetch
  const request = new Request("http://rawroute.test/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: target.modelId, messages: [{ role: "user", content: "hello" }] }), signal: controller.signal })
  await expect(runInWorkspace(workspace, () => proxyGatewayRequestInWorkspace(request, "/v1/chat/completions", { id: "synthetic-gateway-key" }))).rejects.toBeDefined()
  expect(calls).toBe(2)
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  expect(events.filter(event => event.requestedModel === target.modelId).sort((a, b) => (a.attemptIndex ?? 0) - (b.attemptIndex ?? 0)).map(event => ({ final: event.requestFinal, status: event.status }))).toEqual([{ final: false, status: 503 }, { final: true, status: 502 }])
})

test("combo routing retries local RPM capacity but stops on ambiguous provider outcomes", async () => {
  let concurrencyLease: ReturnType<typeof providerCredentialScheduler.acquire> | undefined
  await runInWorkspace(workspace, async () => {
    const first = await providerModel("Capacity primary", { rpmLimit: 1 })
    const second = await providerModel("Capacity fallback")
    await upsertCombo({ combo: "capacity-combo", name: "Capacity combo", members: [{ modelId: first.modelId }, { modelId: second.modelId }] })

    const busyPrimary = await providerModel("Concurrency primary", { maxConcurrency: 1 })
    const busyFallback = await providerModel("Concurrency fallback")
    await upsertCombo({ combo: "concurrency-combo", name: "Concurrency combo", members: [{ modelId: busyPrimary.modelId }, { modelId: busyFallback.modelId }] })
    concurrencyLease = providerCredentialScheduler.acquire({ ownerWorkspaceId: workspace.id, providerId: busyPrimary.provider.id, credentials: [busyPrimary.credential] })
    expect(concurrencyLease.ok).toBe(true)
    if (concurrencyLease.ok) concurrencyLease.markDispatched()

    const credential = (await listProviderApiKeys(first.provider.id))[0]!
    const used = providerCredentialScheduler.acquire({ ownerWorkspaceId: workspace.id, providerId: first.provider.id, credentials: [credential] })
    expect(used.ok).toBe(true)
    if (used.ok) { used.markDispatched(); used.release() }

    const outcomeOne = await providerModel("Ambiguous primary")
    const outcomeTwo = await providerModel("Ambiguous fallback")
    await upsertCombo({ combo: "ambiguous-combo", name: "Ambiguous combo", members: [{ modelId: outcomeOne.modelId }, { modelId: outcomeTwo.modelId }] })
  })

  const capacityCalls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    capacityCalls.push(String(input))
    return chatResponse()
  }) as unknown as typeof fetch
  const capacityResponse = await comboRequest("capacity-combo")
  expect(capacityResponse.status).toBe(200)
  expect(capacityCalls).toHaveLength(1)
  expect(capacityCalls[0]).toContain("capacity-fallback.synthetic.invalid")

  const concurrencyCalls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    concurrencyCalls.push(String(input))
    return chatResponse()
  }) as unknown as typeof fetch
  try {
    const concurrencyResponse = await comboRequest("concurrency-combo")
    expect(concurrencyResponse.status).toBe(200)
    expect(concurrencyCalls).toHaveLength(1)
    expect(concurrencyCalls[0]).toContain("concurrency-fallback.synthetic.invalid")
  } finally {
    if (concurrencyLease?.ok) concurrencyLease.release()
  }

  let ambiguousCalls = 0
  globalThis.fetch = (async () => {
    ambiguousCalls++
    throw new Error("synthetic network outcome is unknown")
  }) as unknown as typeof fetch
  const ambiguousResponse = await comboRequest("ambiguous-combo")
  expect(ambiguousResponse.status).toBe(502)
  expect((await ambiguousResponse.json()).error.code).toBe("provider_request_outcome_unknown")
  expect(ambiguousCalls).toBe(1)
})

test("retries after concurrency admission clears without recording local poll attempts", async () => {
  const target = await runInWorkspace(workspace, () => providerModel("Polled concurrency", { maxConcurrency: 1 }))
  const lease = providerCredentialScheduler.acquire({ ownerWorkspaceId: workspace.id, providerId: target.provider.id, credentials: [target.credential] })
  expect(lease.ok).toBe(true)
  if (!lease.ok) throw new Error("Expected a held concurrency slot.")
  lease.markDispatched()
  let calls = 0
  globalThis.fetch = (async () => { calls++; return chatResponse() }) as unknown as typeof fetch
  try {
    const pending = comboRequest(target.modelId)
    setTimeout(() => lease.release(), 50)
    const response = await pending
    expect(response.status).toBe(200)
    expect(calls).toBe(1)
    const events = await runInWorkspace(workspace, () => listUsageEvents())
    expect(events.filter(event => event.requestedModel === target.modelId).map(event => event.status)).toEqual([200])
  } finally {
    lease.release()
  }
})

test("shapes an exhausted unclassified 429 as a public 503", async () => {
  instantRetries()
  const target = await runInWorkspace(workspace, () => providerModel("Unclassified failure"))
  let calls = 0
  globalThis.fetch = (async () => { calls++; return Response.json({ error: { message: "temporary failure" } }, { status: 429 }) }) as unknown as typeof fetch
  const response = await normalizeRoutingFailure(await runInWorkspace(workspace, () => proxyGatewayRequestInWorkspace(new Request("http://rawroute.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: target.modelId, messages: [{ role: "user", content: "hello" }] }),
  }), "/v1/chat/completions", { id: "synthetic-gateway-key" })))
  expect(response.status).toBe(503)
  expect(calls).toBe(1)
  expect(response.headers.has("retry-after")).toBe(false)
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  expect(events.filter(event => event.requestedModel === target.modelId).map(event => event.requestFinal)).toEqual([true])
})

test("reserves an independent combo fallback after two primary auth failures", async () => {
  const { primary, backup } = await runInWorkspace(workspace, async () => {
    const primary = await providerModel("Fallback primary")
    await upsertProviderApiKey(primary.provider.id, { name: "Primary second", key: "primary-second-synthetic-key", enabled: true })
    await upsertProviderApiKey(primary.provider.id, { name: "Primary third", key: "primary-third-synthetic-key", enabled: true })
    const backup = await providerModel("Fallback backup")
    await upsertCombo({ combo: "auth-fallback", name: "Auth fallback", members: [{ modelId: primary.modelId }, { modelId: backup.modelId }] })
    return { primary, backup }
  })
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${new URL(String(input)).hostname} ${new Headers(init?.headers).get("authorization")}`)
    if (calls.length <= 2) return Response.json({ error: { code: "invalid_api_key", message: "Incorrect API key provided" } }, { status: 401 })
    return chatResponse()
  }) as unknown as typeof fetch
  const response = await comboRequest("auth-fallback")
  expect(response.status).toBe(200)
  expect(calls).toHaveLength(3)
  const primaryHost = new URL(primary.provider.baseUrl).hostname
  const backupHost = new URL(backup.provider.baseUrl).hostname
  expect(calls[0]).toContain(primaryHost)
  expect(calls[1]).toContain(primaryHost)
  expect(calls[0]).not.toBe(calls[1])
  expect(calls[2]).toContain(backupHost)
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  const attempts = events.filter(event => event.requestedModel === "auth-fallback").sort((a, b) => (a.attemptIndex ?? 0) - (b.attemptIndex ?? 0))
  expect(attempts.map(event => ({ status: event.status, final: event.requestFinal, index: event.attemptIndex }))).toEqual([
    { status: 401, final: false, index: 0 },
    { status: 401, final: false, index: 1 },
    { status: 200, final: true, index: 2 },
  ])
  expect(attempts.at(-1)).toMatchObject({ inputTokens: 1, outputTokens: 1, totalTokens: 2 })
})

test("tries ordered combo models on one provider before falling back", async () => {
  await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({
      name: "Ordered combo provider",
      prefix: "ordered-combo",
      baseUrl: "https://ordered-combo.synthetic.invalid/v1",
      protocol: "openai-chat",
      authType: "bearer",
      headers: {},
      enabled: true,
    })
    await upsertProviderApiKey(provider.id, { name: "Ordered key", key: "ordered-combo-synthetic-key", enabled: true })
    const modelIds: string[] = []
    for (const model of ["a", "b", "c", "d"]) {
      const gatewayModelId = `ordered-combo/${model}`
      await upsertModel(provider.id, { gatewayModelId, name: `Model ${model}`, upstreamModel: model, enabled: true })
      modelIds.push(gatewayModelId)
    }
    await upsertCombo({ combo: "ordered-combo", name: "Ordered combo", members: modelIds.map(modelId => ({ modelId })) })
  })
  const models: string[] = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { model } = JSON.parse(String(init?.body)) as { model: string }
    models.push(model)
    if (model === "c") return chatResponse()
    return Response.json({ error: { code: "model_not_found", message: "Model was not found" } }, { status: 404 })
  }) as unknown as typeof fetch
  const response = await comboRequest("ordered-combo")
  expect(response.status).toBe(200)
  expect(models).toEqual(["a", "b", "c"])
  expect(await response.json()).toMatchObject({ id: "chatcmpl-synthetic", choices: [{ message: { content: "hello" }, finish_reason: "stop" }] })
})

test("falls back once from duplicate-key credentials to an independent combo member", async () => {
  const { primary, backup, first, second } = await runInWorkspace(workspace, async () => {
    const primary = await providerModel("Duplicate key primary")
    const second = await upsertProviderApiKey(primary.provider.id, { name: "Duplicate primary key", key: primary.credential.key, credentialKind: "api-key", enabled: true })
    const backup = await providerModel("Duplicate key backup")
    await upsertCombo({ combo: "duplicate-key-combo", name: "Duplicate key", members: [{ modelId: primary.modelId }, { modelId: backup.modelId }] })
    return { primary, backup, first: primary.credential, second }
  })
  expect(second.id).not.toBe(first.id)
  expect(second.key).toBe(first.key)
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method} ${new URL(String(input)).hostname}`)
    if (new URL(String(input)).hostname === new URL(primary.provider.baseUrl).hostname) {
      return Response.json({ error: { code: "invalid_api_key", message: "Incorrect API key provided" } }, { status: 401 })
    }
    return chatResponse()
  }) as unknown as typeof fetch
  const response = await comboRequest("duplicate-key-combo")
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ id: "chatcmpl-synthetic", choices: [{ finish_reason: "stop" }] })
  expect(calls).toEqual([`POST ${new URL(primary.provider.baseUrl).hostname}`, `POST ${new URL(backup.provider.baseUrl).hostname}`])
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  const attempts = events.filter(event => event.requestedModel === "duplicate-key-combo").sort((a, b) => (a.attemptIndex ?? 0) - (b.attemptIndex ?? 0))
  expect(attempts.map(event => ({ status: event.status, final: event.requestFinal, index: event.attemptIndex }))).toEqual([
    { status: 401, final: false, index: 0 },
    { status: 200, final: true, index: 1 },
  ])
})

test("shares overload cooldown by endpoint while independent providers still fall back", async () => {
  const { primary, backup } = await runInWorkspace(workspace, async () => {
    const primary = await providerModel("Shared cooldown primary")
    await upsertProviderApiKey(primary.provider.id, { name: "Second primary key", key: "shared-cooldown-second-key", enabled: true })
    const backup = await providerModel("Shared cooldown backup")
    await upsertCombo({ combo: "shared-cooldown-combo", name: "Shared cooldown", members: [{ modelId: primary.modelId }, { modelId: backup.modelId }] })
    return { primary, backup }
  })
  let now = 0
  const waits: number[] = []
  setGatewayRetryOptionsForTests({ traffic: new RetryTraffic(), now: () => now, random: () => 0, wait: async ms => { waits.push(ms); now += ms } })
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const host = new URL(String(input)).hostname
    calls.push(host)
    if (host === new URL(primary.provider.baseUrl).hostname) {
      return Response.json({ error: { code: "overloaded_error", message: "Overloaded" } }, { status: 503, headers: { "retry-after": "30" } })
    }
    if (host === new URL(backup.provider.baseUrl).hostname) return chatResponse()
    throw new Error(`Unexpected upstream host ${host}.`)
  }) as unknown as typeof fetch
  const response = await comboRequest("shared-cooldown-combo")
  expect(response.status).toBe(200)
  expect(calls).toEqual([new URL(primary.provider.baseUrl).hostname, new URL(backup.provider.baseUrl).hostname])
  expect(waits).toEqual([])
  const blocked = await comboRequest(primary.modelId)
  expect(blocked.ok).toBe(false)
  expect(calls).toHaveLength(2)
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  expect(events.filter(event => event.requestedModel === primary.modelId)).toHaveLength(0)
})

test("does not rotate after an invalid payload", async () => {
  await runInWorkspace(workspace, async () => {
    const primary = await providerModel("Invalid payload primary")
    const backup = await providerModel("Invalid payload backup")
    await upsertCombo({ combo: "invalid-payload-combo", name: "Invalid payload", members: [{ modelId: primary.modelId }, { modelId: backup.modelId }] })
  })
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return Response.json({ error: { code: "invalid_request_error", message: "Invalid payload" } }, { status: 400 })
  }) as unknown as typeof fetch
  const response = await comboRequest("invalid-payload-combo")
  expect(response.status).toBe(400)
  expect(calls).toBe(1)
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  expect(events.filter(event => event.requestedModel === "invalid-payload-combo").map(event => ({ final: event.requestFinal, status: event.status }))).toEqual([{ final: true, status: 400 }])
})

test("falls back after an explicit model-specific rejection", async () => {
  const { backup } = await runInWorkspace(workspace, async () => {
    const primary = await providerModel("Model specific primary")
    const backup = await providerModel("Model specific backup")
    await upsertCombo({ combo: "model-specific-combo", name: "Model specific", members: [{ modelId: primary.modelId }, { modelId: backup.modelId }] })
    return { backup }
  })
  let calls = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls++
    if (new URL(String(input)).hostname === new URL(backup.provider.baseUrl).hostname) return chatResponse()
    return Response.json({ error: { code: "model_not_found", message: "Model was not found" } }, { status: 404 })
  }) as unknown as typeof fetch
  const response = await comboRequest("model-specific-combo")
  expect(response.status).toBe(200)
  expect(calls).toBe(2)
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  expect(events.filter(event => event.requestedModel === "model-specific-combo").sort((a, b) => (a.attemptIndex ?? 0) - (b.attemptIndex ?? 0)).map(event => ({ status: event.status, final: event.requestFinal }))).toEqual([{ status: 404, final: false }, { status: 200, final: true }])
})

for (const status of [500, 502, 504]) test(`does not rotate after an ambiguous bare upstream ${status}`, async () => {
  await runInWorkspace(workspace, async () => {
    const primary = await providerModel(`Ambiguous primary ${status}`)
    const backup = await providerModel(`Ambiguous backup ${status}`)
    await upsertCombo({ combo: `ambiguous-bare-${status}`, name: "Ambiguous bare", members: [{ modelId: primary.modelId }, { modelId: backup.modelId }] })
  })
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return Response.json({ error: { message: "failure" } }, { status })
  }) as unknown as typeof fetch
  const response = await comboRequest(`ambiguous-bare-${status}`)
  expect(response.status).toBe(status)
  expect(calls).toBe(1)
  const events = await runInWorkspace(workspace, () => listUsageEvents())
  expect(events.filter(event => event.requestedModel === `ambiguous-bare-${status}`).map(event => ({ final: event.requestFinal, status: event.status }))).toEqual([{ final: true, status }])
})

test("preserves valid Retry-After only for confirmed limits and clear overloads", async () => {
  const opaque = await normalizeRoutingFailure(Response.json({ error: { code: "upstream_error", message: "Temporary provider failure" } }, { status: 429, headers: { "retry-after": "120" } }))
  expect(opaque.status).toBe(429)
  expect(opaque.headers.get("retry-after")).toBe("120")
  await expect(opaque.json()).resolves.toMatchObject({ error: { code: "upstream_error" } })
  for (const hint of [undefined, "soon"] as const) {
    const synthetic = await normalizeRoutingFailure(Response.json({ error: { message: "temporary failure" } }, { status: 429, headers: hint ? { "retry-after": hint } : undefined }))
    expect(synthetic.status).toBe(503)
    expect(synthetic.headers.has("retry-after")).toBe(false)
  }
  const marker = await normalizeRoutingFailure(Response.json({ error: { message: "temporary failure" } }, { status: 429, headers: { "x-rawroute-combo-terminal": "1" } }))
  expect(marker.status).toBe(503)
  const budget = await normalizeRoutingFailure(Response.json({ error: { message: "Weekly budget exceeded." } }, { status: 429, headers: { "retry-after": "60", "x-rawroute-combo-terminal": "1" } }))
  expect(budget.status).toBe(429)
  expect(budget.headers.get("retry-after")).toBe("60")
  for (const status of [503, 529]) {
    const overload = await normalizeRoutingFailure(Response.json({ error: { type: "overloaded_error", message: "Overloaded" } }, { status, headers: { "retry-after": "30" } }))
    expect(overload.status).toBe(status)
    expect(overload.headers.get("retry-after")).toBe("30")
  }
  for (const status of [500, 502, 504, 401, 403]) {
    const ambiguous = await normalizeRoutingFailure(Response.json({ error: { message: "failure" } }, { status, headers: { "retry-after": "30" } }))
    expect(ambiguous.status).toBe(status)
    expect(ambiguous.headers.has("retry-after")).toBe(false)
  }
})

test("combo-member policy probes use provider admission without a caller identity", async () => {
  const target = await runInWorkspace(workspace, () => providerModel("Policy admission", { maxConcurrency: 1 }))
  const credential = (await runInWorkspace(workspace, () => listProviderApiKeys(target.provider.id)))[0]!
  const held = await runInWorkspace(workspace, () => providerCredentialScheduler.acquire({
    ownerWorkspaceId: workspace.id,
    providerId: target.provider.id,
    credentials: [credential],
  }))
  expect(held.ok).toBe(true)
  if (!held.ok) throw new Error("Expected to hold the synthetic provider credential.")
  held.markDispatched()

  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls++
    return chatResponse()
  }) as unknown as typeof fetch
  try {
    const result = await runInWorkspace(workspace, () => testComboMemberPolicy({
      modelId: target.modelId,
      customPayload: { temperature: 0.25 },
    }))
    expect(result.status).toBe("unverified")
    expect(result.httpStatus).toBe(503)
    expect(fetchCalls).toBe(0)
  } finally {
    held.release()
  }
})

test("shared-model combo contention uses the resolved owner's credential pool", async () => {
  const [owner, recipient] = await runInWorkspace(workspace, async () => Promise.all([
    createWorkspace("Scheduler share owner"),
    createWorkspace("Scheduler share recipient"),
  ]))
  const target = await runInWorkspace(owner, () => providerModel("Shared owner provider", { maxConcurrency: 1 }))
  const [share] = await runInWorkspace(owner, () => setModelShareTargets(target.model.id, [recipient.id]))
  const credential = (await runInWorkspace(owner, () => listProviderApiKeys(target.provider.id)))[0]!
  const held = await runInWorkspace(owner, () => providerCredentialScheduler.acquire({
    ownerWorkspaceId: owner.id,
    providerId: target.provider.id,
    credentials: [credential],
  }))
  expect(held.ok).toBe(true)
  if (!held.ok) throw new Error("Expected to hold the owner's synthetic credential.")
  held.markDispatched()

  await runInWorkspace(recipient, () => upsertCombo({
    combo: "shared-capacity-combo",
    name: "Shared capacity combo",
    members: [{ modelId: target.modelId, sharedModelId: share!.id }],
  }))
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls++
    return chatResponse()
  }) as unknown as typeof fetch
  try {
    const response = await runInWorkspace(recipient, () => proxyGatewayRequestInWorkspace(new Request("http://rawroute.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "shared-capacity-combo", messages: [{ role: "user", content: "hello" }] }),
    }), "/v1/chat/completions", { id: "synthetic-consumer-key" }))
    expect(response.status).toBe(503)
    expect((await response.json()).error.code).toBe("provider_credential_concurrency_limit")
    expect(fetchCalls).toBe(0)
  } finally {
    held.release()
  }
})
