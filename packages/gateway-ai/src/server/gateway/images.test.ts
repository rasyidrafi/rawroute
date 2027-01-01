import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { configurePlatformServer, createWorkspace, resetWorkspacesForTests } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { resetAnalyticsForTests, setBudgetBypassEnabled, setBudgetUnlimitedSettings, upsertBudget } from "../analytics"
import { registerCodexCredential } from "../codex-credentials"
import { setCodexUpstreamFetchForTests } from "../codex/upstream"
import { _resetMemoryBackend, createApiKey, upsertProvider } from "../store"
import { activeGatewayExecutions, drainGatewayExecutions, resumeGatewayExecutions } from "./admission"
import { proxyGatewayRequest } from "./gateway"

const workspace = { id: "default", storageMode: "scoped" as const }
let keyId: string
let calls: number

function mockUpstream(handler: (init: RequestInit) => Response) {
  setCodexUpstreamFetchForTests(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls++
    expect(String(input)).toBe("https://chatgpt.com/backend-api/codex/images/generations")
    expect(init?.redirect).toBe("error")
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer oauth-test-token")
    return handler(init!)
  }, { preconnect: () => { throw new Error("Unexpected preconnect") } }))
}

beforeEach(async () => {
  await closeLocalDatabase()
  Object.assign(process.env, { NODE_ENV: "test", STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  _resetMemoryBackend(); resetAnalyticsForTests(); resumeGatewayExecutions()
  configurePlatformServer({ identity: { initialize: () => {}, changed: () => {} }, participants: [] })
  await resetWorkspacesForTests()
  await runInWorkspace(workspace, async () => {
    keyId = (await createApiKey("Image key", "image-token")).id
    const provider = await upsertProvider({ name: "Codex", prefix: "codex", baseUrl: "https://example.invalid", protocol: "openai-responses", authType: "bearer", enabled: true })
    await registerCodexCredential(provider.id, { accountId: "account-image-test", secrets: { accessToken: "oauth-test-token" } })
  })
  calls = 0
  mockUpstream(() => Response.json({ created: 1780000000, data: [{ b64_json: "YWJj" }] }))
})

afterEach(async () => {
  await drainGatewayExecutions(1000)
  resumeGatewayExecutions(); setCodexUpstreamFetchForTests()
  await closeLocalDatabase(); await resetWorkspacesForTests(); _resetMemoryBackend()
})

function generate(body: string | Record<string, unknown>, token = "image-token", signal?: AbortSignal) {
  return proxyGatewayRequest(new Request("http://local/v1/images/generations", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body), signal,
  }))
}

test("validates image input before dispatch and defaults to the advertised model", async () => {
  expect((await generate("{broken")).status).toBe(400)
  expect((await generate({ prompt: "" })).status).toBe(400)
  expect((await generate({ prompt: "circle", model: "gpt-5.4" })).status).toBe(404)
  expect((await generate({ prompt: "circle", stream: "yes" })).status).toBe(400)
  expect((await generate({ prompt: "circle", response_format: "url" })).status).toBe(400)
  expect((await generate("x".repeat(262_145))).status).toBe(413)
  expect(calls).toBe(0)
  mockUpstream(init => {
    expect(init.method).toBe("POST")
    expect(new Headers(init.headers).get("chatgpt-account-id")).toBe("account-image-test")
    expect(JSON.parse(String(init.body))).toEqual({ model: "gpt-image-2", prompt: "circle", n: 2, output_format: "webp" })
    return Response.json({ created: 1780000000, data: [{ b64_json: "YWJj" }, { b64_json: "YWJj" }], usage: { total_tokens: 15 } })
  })
  const response = await generate({ prompt: "circle", n: 2, output_format: "webp", response_format: "b64_json" })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ data: [{ b64_json: "YWJj" }, { b64_json: "YWJj" }], usage: { total_tokens: 15 } })
  expect(calls).toBe(1)
  expect(activeGatewayExecutions()).toBe(0)
})

test("respects workspace isolation, spend budgets and Unlimited Mode exclusions", async () => {
  const other = await createWorkspace("Other images workspace")
  await runInWorkspace(other, () => createApiKey("Other image key", "other-image-token"))
  expect((await generate({ prompt: "circle" }, "other-image-token")).status).toBe(503)
  await runInWorkspace(workspace, () => upsertBudget({ apiKeyId: keyId, enabled: true, weeklyLimitMicros: 100_000 }))
  expect((await generate({ prompt: "circle" })).status).toBe(503)
  await runInWorkspace(workspace, async () => {
    await setBudgetUnlimitedSettings({ excludedModelIds: ["codex/gpt-image-2"] })
    await setBudgetBypassEnabled(true)
  })
  expect((await generate({ prompt: "circle" })).status).toBe(403)
  expect(calls).toBe(0)
})

test("does not replay an upstream failure or return its private body or headers", async () => {
  mockUpstream(() => Response.json({ error: "private details" }, { status: 429, headers: { "retry-after": "12", "set-cookie": "private=1" } }))
  const limited = await generate({ prompt: "circle" })
  expect(limited.status).toBe(429)
  expect(limited.headers.get("retry-after")).toBe("12")
  expect(limited.headers.has("set-cookie")).toBe(false)
  expect(await limited.text()).not.toContain("private details")
  mockUpstream(() => Response.json({ created: 1780000000, data: [] }))
  expect((await generate({ prompt: "circle" })).status).toBe(502)
  expect(calls).toBe(2)
})

test("honors image retry hints at full value without replaying a generation", async () => {
  let now = performance.now()
  const clock = spyOn(performance, "now").mockImplementation(() => now)
  try {
    mockUpstream(() => new Response(null, { status: 429, headers: { "retry-after": "300", "retry-after-ms": "3600000" } }))
    for (const seconds of [300, 300, 300]) {
      const limited = await generate({ prompt: "circle" })
      expect(limited.status).toBe(429)
      expect(limited.headers.get("retry-after")).toBe(String(seconds))
      expect(limited.headers.has("retry-after-ms")).toBe(false)
      expect(limited.headers.get("x-should-retry")).toBe("false")
      now += seconds * 1_000
    }
    expect(calls).toBe(3)
  } finally {
    clock.mockRestore()
  }
})

test("drain cancels a pending image upload without dispatching it", async () => {
  const upload = Promise.withResolvers<void>()
  const request = new Request("http://local/v1/images/generations", {
    method: "POST", headers: { authorization: "Bearer image-token", "content-type": "application/json" },
    body: new ReadableStream<Uint8Array>({ pull() { upload.resolve() } }, { highWaterMark: 0 }),
  })
  const response = proxyGatewayRequest(request)
  await upload.promise
  expect(activeGatewayExecutions()).toBe(1)
  await drainGatewayExecutions(1000)
  expect((await response).status).toBe(503)
  expect(calls).toBe(0)
})

test("holds gateway admission through stream and cancels upstream on drain", async () => {
  let cancelled = false
  mockUpstream(init => {
    expect(new Headers(init.headers).get("accept")).toBe("text/event-stream")
    return new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true } }), { headers: { "content-type": "text/event-stream" } })
  })
  const response = await generate({ prompt: "circle", stream: true })
  expect(response.status).toBe(200)
  expect(activeGatewayExecutions()).toBe(1)
  await drainGatewayExecutions(1000)
  expect(activeGatewayExecutions()).toBe(0)
  expect(cancelled).toBe(true)
  await expect(response.text()).rejects.toThrow()
  expect((await generate({ prompt: "circle" })).status).toBe(503)
  expect(calls).toBe(1)
})
