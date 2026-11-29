import { afterEach, beforeEach, expect, test } from "bun:test"
import { closeLocalCache } from "@rawroute/platform/server/local-cache"
import { DEFAULT_WORKSPACE_ID } from "@rawroute/platform/contracts/workspace"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { upsertProvider, upsertProviderApiKey, deleteProvider, deleteProviderApiKey, _resetMemoryBackend } from "../../../../../../../../store"
import { setKenariFetchForTests, setTokenHarborFetchForTests } from "../../../../../../../../provider-account"
import { GET } from "./index"

const workspace = { id: DEFAULT_WORKSPACE_ID, storageMode: "scoped" as const }

beforeEach(async () => {
  await closeLocalDatabase()
  await closeLocalCache()
  Object.assign(process.env, { NODE_ENV: "test", STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  globalThis.__rawrouteMemoryAudit = []
  _resetMemoryBackend()
  setKenariFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const auth = new Headers(init?.headers).get("authorization") ?? ""
    if ((globalThis as unknown as { __accountCalls?: unknown[] }).__accountCalls) (globalThis as unknown as { __accountCalls: unknown[] }).__accountCalls.push({ url: url.toString(), auth })
    if (url.pathname === "/v1/account/balance") return Response.json({ object: "account.balance", balance_micro_idr: 5_000_000, reserved_micro_idr: 0, available_micro_idr: 5_000_000, currency: "IDR" })
    if (url.pathname === "/v1/account/quota") return Response.json({ plan: null, coupon: null, alert_pct: 80 })
    if (url.pathname === "/v1/usage") {
      return Response.json({
        object: "usage.summary", start: 0, end: 0, data: [],
        total: { requests: 3, prompt_tokens: 10, completion_tokens: 5, cached_prompt_tokens: 0, cache_write_prompt_tokens: 0, cost_micro_idr: 500_000, catalog_micro_idr: 500_000 },
      })
    }
    return Response.json({}, { status: 404 })
  }) as typeof fetch)
})

afterEach(async () => {
  setKenariFetchForTests(undefined)
  setTokenHarborFetchForTests(undefined)
  await closeLocalDatabase()
  await closeLocalCache()
})

async function createKenariKey(name: string, key: string) {
  const provider = await upsertProvider({
    name: "Kenari",
    prefix: `kenari-${name}`,
    baseUrl: "https://kenari.id/v1",
    protocol: "openai-chat",
    authType: "bearer",
    headers: {},
    enabled: true,
  })
  const apiKey = await upsertProviderApiKey(provider.id, { name, key })
  return { provider, apiKey }
}

test("returns account data for exactly the selected key, never another key", async () => {
  await runInWorkspace(workspace, async () => {
    const first = await createKenariKey("first", "kn-first-secret")
    const provider = first.provider
    const second = await upsertProviderApiKey(provider.id, { name: "second", key: "kn-second-secret" })

    const response = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: first.apiKey.id })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.status).toBe("supported")
    expect(body.apiKey).toMatchObject({ id: first.apiKey.id, name: "first" })
    expect(body.account.available).toBe("Rp 5")
    expect(body.account.requests).toBe("3")
    expect(body.sharedAccountNote).toContain("Other keys")

    const other = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: second.id })
    expect((await other.json()).apiKey.id).toBe(second.id)
  })
})

test("distinct keys send distinct outbound secrets and receive distinct page identity", async () => {
  await runInWorkspace(workspace, async () => {
    const first = await createKenariKey("distinct-first", "kn-distinct-first")
    const second = await upsertProviderApiKey(first.provider.id, { name: "distinct-second", key: "kn-distinct-second" })
    const calls: { url: string; auth: string | null }[] = []
    ;(globalThis as unknown as { __accountCalls: typeof calls }).__accountCalls = calls

    await GET(new Request("http://rawroute.test/account"), { providerId: first.provider.id, apiKeyId: first.apiKey.id })
    await GET(new Request("http://rawroute.test/account"), { providerId: first.provider.id, apiKeyId: second.id })

    const firstCalls = calls.filter((call) => call.auth === "Bearer kn-distinct-first")
    const secondCalls = calls.filter((call) => call.auth === "Bearer kn-distinct-second")
    expect(firstCalls.length).toBe(3)
    expect(secondCalls.length).toBe(3)
    expect(firstCalls.every((call) => call.url.startsWith("https://kenari.id/v1/"))).toBe(true)
    expect(secondCalls.every((call) => call.url.startsWith("https://kenari.id/v1/"))).toBe(true)
    expect(calls.some((call) => call.auth === "Bearer kn-distinct-first" || call.auth === "Bearer kn-distinct-second")).toBe(true)
  })
})

test("wrong workspace, deleted key, deleted provider and ineligible provider make no calls", async () => {
  await runInWorkspace(workspace, async () => {
    const first = await createKenariKey("wrong-workspace", "kn-wrong-workspace")
    const calls: { url: string; auth: string | null }[] = []
    ;(globalThis as unknown as { __accountCalls: typeof calls }).__accountCalls = calls

    await runInWorkspace({ id: "other-workspace", storageMode: "scoped" }, async () => {
      const wrongWorkspace = await GET(new Request("http://rawroute.test/account"), { providerId: first.provider.id, apiKeyId: first.apiKey.id })
      expect(wrongWorkspace.status).toBe(404)
    })
    expect(calls).toHaveLength(0)

    await deleteProviderApiKey(first.provider.id, first.apiKey.id)
    calls.length = 0
    const deletedKey = await GET(new Request("http://rawroute.test/account"), { providerId: first.provider.id, apiKeyId: first.apiKey.id })
    expect(deletedKey.status).toBe(404)
    expect(calls).toHaveLength(0)

    const second = await createKenariKey("delete-provider", "kn-delete-provider")
    await deleteProvider(second.provider.id)
    calls.length = 0
    const deletedProvider = await GET(new Request("http://rawroute.test/account"), { providerId: second.provider.id, apiKeyId: second.apiKey.id })
    expect(deletedProvider.status).toBe(404)
    expect(calls).toHaveLength(0)

    const example = await upsertProvider({ name: "Example ineligible", prefix: "example-ineligible", baseUrl: "https://api.example.test/v1", protocol: "openai-chat", authType: "bearer", headers: {}, enabled: true })
    const exampleKey = await upsertProviderApiKey(example.id, { name: "main", key: "example-secret-value" })
    calls.length = 0
    const ineligible = await GET(new Request("http://rawroute.test/account"), { providerId: example.id, apiKeyId: exampleKey.id })
    expect((await ineligible.json()).status).toBe("unsupported")
    expect(calls).toHaveLength(0)

    const spoof = await upsertProvider({ name: "Spoof", prefix: "spoof-kenari", baseUrl: "https://kenari.id/v1?evil=1", protocol: "openai-chat", authType: "bearer", headers: {}, enabled: true })
    const spoofKey = await upsertProviderApiKey(spoof.id, { name: "main", key: "kn-spoof" })
    const spoofResponse = await GET(new Request("http://rawroute.test/account"), { providerId: spoof.id, apiKeyId: spoofKey.id })
    expect((await spoofResponse.json()).status).toBe("unsupported")
  })
})

test("secret is never echoed and 404/400 cases are exact", async () => {
  await runInWorkspace(workspace, async () => {
    const { provider, apiKey } = await createKenariKey("leak", "kn-leak-secret")
    const ok = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
    expect(JSON.stringify(await ok.json())).not.toContain("kn-leak-secret")

    const missingKey = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: "nope" })
    expect(missingKey.status).toBe(404)
    const missingProvider = await GET(new Request("http://rawroute.test/account"), { providerId: "nope", apiKeyId: apiKey.id })
    expect(missingProvider.status).toBe(404)
  })
})

test("successful upstream display fields cannot echo the selected key", async () => {
  const secret = "kn-echo-plan-model-window-7f3a"
  setKenariFetchForTests((async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.pathname === "/v1/account/balance") {
      return Response.json({ object: "account.balance", balance_micro_idr: 5_000_000, reserved_micro_idr: 0, available_micro_idr: 5_000_000, currency: "IDR" })
    }
    if (url.pathname === "/v1/account/quota") {
      return Response.json({
        plan: {
          name: `Plan ${secret}`,
          windows: {
            week: { used_rp: 12000, budget_rp: 75000, used_frac: 0.16, resets_at: "2026-10-13T07:12:00Z" },
            constructor: { used_rp: 1, budget_rp: 100 },
            [secret]: { used_rp: 2, budget_rp: 200 },
          },
        },
        coupon: null,
        alert_pct: 80,
      })
    }
    if (url.pathname === "/v1/usage") {
      return Response.json({
        object: "usage.summary", start: 0, end: 0,
        data: [
          { model: `leak-${secret}-model`, requests: 5 },
          { model: "safe-model", requests: 7 },
        ],
        total: { requests: 12, prompt_tokens: 10, completion_tokens: 5, cost_micro_idr: 500_000, catalog_micro_idr: 500_000 },
      })
    }
    return Response.json({}, { status: 404 })
  }) as typeof fetch)

  await runInWorkspace(workspace, async () => {
    const { provider, apiKey } = await createKenariKey("echo", secret)
    const response = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).not.toContain(secret)
    const body = JSON.parse(text)
    expect(body.status).toBe("supported")
    expect(body.sections).toEqual({ balance: "success", quota: "success", usage: "success" })
    expect(body.account.plan).toBeUndefined()
    expect(body.account.windows).toEqual([expect.objectContaining({ label: "Weekly", percent: 16, used: "Rp 12,000", limit: "Rp 75,000" })])
    expect(body.account.models).toEqual([{ name: "safe-model", requests: "7", share: 58 }])
    expect(body.account.requests).toBe("12")
  })
})

test("reserved codex prefix is unsupported and makes no outbound call", async () => {
  await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({
      name: "Kenari codex prefix",
      prefix: "codex",
      baseUrl: "https://kenari.id/v1",
      protocol: "openai-chat",
      authType: "bearer",
      headers: {},
      enabled: true,
    })
    const apiKey = await upsertProviderApiKey(provider.id, { name: "main", key: "kn-codex-prefix" })
    const calls: { url: string; auth: string | null }[] = []
    ;(globalThis as unknown as { __accountCalls: typeof calls }).__accountCalls = calls
    const response = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error.message).toContain("Codex accounts do not have")
    expect(calls).toHaveLength(0)
  })
})

test("unsupported providers return an unsupported page state, not an error", async () => {  await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({
      name: "Example",
      prefix: "example-account",
      baseUrl: "https://api.example.test/v1",
      protocol: "openai-chat",
      authType: "bearer",
      headers: {},
      enabled: true,
    })
    const apiKey = await upsertProviderApiKey(provider.id, { name: "main", key: "example-secret" })
    const response = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.status).toBe("unsupported")
    expect(body.message).toContain("does not offer")
  })
})

test("authType none is unsupported and makes no outbound call", async () => {
  await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({
      name: "Kenari none",
      prefix: "kenari-none-auth",
      baseUrl: "https://kenari.id/v1",
      protocol: "openai-chat",
      authType: "none",
      headers: {},
      enabled: true,
    })
    const apiKey = await upsertProviderApiKey(provider.id, { name: "main", key: "kn-none-auth" })
    const calls: { url: string; auth: string | null }[] = []
    ;(globalThis as unknown as { __accountCalls: typeof calls }).__accountCalls = calls
    const response = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
    const body = await response.json()
    expect(body.status).toBe("unsupported")
    expect(calls).toHaveLength(0)
  })
})

test("deletion during upstream wait does not abort the already-dispatched read", async () => {
  const resolvers: Array<() => void> = []
  setKenariFetchForTests((async () => {
    await new Promise<void>((resolve) => resolvers.push(resolve))
    return Response.json({ object: "account.balance", balance_micro_idr: 2_000_000, reserved_micro_idr: 0, available_micro_idr: 2_000_000, currency: "IDR" })
  }) as unknown as typeof fetch)
  await runInWorkspace(workspace, async () => {
    const { provider, apiKey } = await createKenariKey("race", "kn-delete-race")
    const pending = GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
    while (resolvers.length < 3) await new Promise((resolve) => setTimeout(resolve, 1))
    await deleteProviderApiKey(provider.id, apiKey.id)
    for (const resolve of resolvers) resolve()
    const response = await pending
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.status).toBe("supported")
    expect(body.account.available).toBe("Rp 2")
  })
  resolvers.forEach((resolve) => resolve())
})


test("Token Harbor starts one selected-key account read inside a SQLite snapshot and awaits outside the queue", async () => {
  await closeLocalDatabase()
  Object.assign(process.env, { STORAGE_BACKEND: "sqlite", SQLITE_PATH: ":memory:" })
  let release: (() => void) | undefined
  let started: (() => void) | undefined
  const ready = new Promise<void>(resolve => { started = resolve })
  const hold = new Promise<void>(resolve => { release = resolve })
  const calls: string[] = []
  setTokenHarborFetchForTests((async (_url, init) => {
    calls.push(new Headers(init?.headers).get("authorization") ?? "")
    started?.()
    await hold
    return Response.json({ on_plan: false, plan_name: null, plan_used_pct: 0, plan_exhausted: false, used_pct: 5, exhausted: false, models_enabled: true, activated: true, reset_at: null })
  }) as typeof fetch)
  await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({ name: "Harbor", prefix: "harbor", baseUrl: "https://tokenharbor.ai", protocol: "anthropic-messages", authType: "x-api-key", headers: {}, enabled: true })
    const apiKey = await upsertProviderApiKey(provider.id, { name: "selected", key: "harbor-test-secret" })
    const pending = GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
    await ready
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        deleteProviderApiKey(provider.id, apiKey.id),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("SQLite write blocked by upstream request")), 2000) }),
      ])
    } finally {
      clearTimeout(timer)
      release?.()
    }
    const response = await pending
    const text = await response.text()
    expect(text).not.toContain("harbor-test-secret")
    expect(JSON.parse(text).account.windows[0].percent).toBe(5)
    expect(calls).toEqual(["Bearer harbor-test-secret"])
  })
})

test("ineligible Token Harbor configurations make no outbound account calls", async () => {
  let calls = 0
  setTokenHarborFetchForTests((async () => { calls++; throw new Error("unexpected call") }) as unknown as typeof fetch)
  await runInWorkspace(workspace, async () => {
    for (const [index, baseUrl, protocol, authType] of [
      [0, "https://api.tokenharbor.ai/v1", "openai-chat", "bearer"],
      [1, "https://tokenharbor.ai/v1?redirect=evil", "openai-chat", "bearer"],
      [2, "https://tokenharbor.ai/v1", "openai-chat", "x-api-key"],
      [3, "https://tokenharbor.ai/v2", "anthropic-messages", "bearer"],
    ] as const) {
      const provider = await upsertProvider({ name: `Ineligible ${index}`, prefix: `ineligible-harbor-${index}`, baseUrl, protocol, authType, headers: {}, enabled: true })
      const apiKey = await upsertProviderApiKey(provider.id, { name: "key", key: "synthetic-key" })
      const response = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
      expect((await response.json()).status).toBe("unsupported")
    }
  })
  expect(calls).toBe(0)
})

test("Token Harbor upstream rejection returns a sanitized dashboard error state", async () => {
  setTokenHarborFetchForTests((async () => Response.json({ error: "email_verification_required", message: "synthetic-key" }, { status: 403 })) as unknown as typeof fetch)
  await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({ name: "Harbor", prefix: "harbor-rejected", baseUrl: "https://tokenharbor.ai/v1", protocol: "openai-chat", authType: "bearer", headers: {}, enabled: true })
    const apiKey = await upsertProviderApiKey(provider.id, { name: "key", key: "synthetic-key" })
    const response = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).not.toContain("synthetic-key")
    const body = JSON.parse(text)
    expect(body.status).toBe("error")
    expect(body.message).toContain("Verify the account email")
    expect(body.account).toBeUndefined()
  })
})
