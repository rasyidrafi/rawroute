import { afterEach, beforeEach, expect, test } from "bun:test"
import { closeLocalCache } from "@rawroute/platform/server/local-cache"
import { DEFAULT_WORKSPACE_ID } from "@rawroute/platform/contracts/workspace"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { applyCatalog, upsertProvider, upsertProviderApiKey, deleteProvider, deleteProviderApiKey, _resetMemoryBackend } from "../../../../../../../../store"
import { GET, POST } from "./index"

let managementTarget: { providerId: string; apiKeyId: string } | undefined
const adapters = [
  { id: "kenari", name: "Kenari", hostname: "kenari.id", credential: "inference" as const, rules: [{ path: "/v1", protocols: ["openai-chat"], auth: ["bearer"] }] },
  { id: "tokenharbor", name: "Token Harbor", hostname: "tokenharbor.ai", credential: "inference" as const, rules: [
    { path: "/v1", protocols: ["openai-chat"], auth: ["bearer"] },
    { path: "/", protocols: ["anthropic-messages"], auth: ["bearer", "x-api-key"] },
  ] },
]

const originalSocket = process.env.RAWROUTE_BRIDGE_SOCKET
let server: Bun.Server<undefined>
let handle: (request: Request) => Response | Promise<Response>
const calls: { url: string; auth: string | null }[] = []
function success(account: object) {
  return Response.json({ account, sections: { balance: "success", quota: "unavailable", usage: "unavailable" }, sectionErrors: [], partial: false })
}
const workspace = { id: DEFAULT_WORKSPACE_ID, storageMode: "scoped" as const }

beforeEach(async () => {
  await closeLocalDatabase()
  await closeLocalCache()
  Object.assign(process.env, { NODE_ENV: "test", STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  globalThis.__rawrouteMemoryAudit = []
  _resetMemoryBackend()
  managementTarget = undefined
  calls.length = 0
  handle = () => success({ available: 5, currency: "IDR", requests: 3 })
  const unix = "/tmp/rawroute-" + crypto.randomUUID() + ".sock"
  process.env.RAWROUTE_BRIDGE_SOCKET = unix
  server = Bun.serve({ unix, fetch(request) {
    if (new URL(request.url).pathname === "/v1/account/providers") return Response.json(managementTarget ? [{
      id: "managed", name: "Managed", hostname: "managed.test", credential: "bridge", targets: [managementTarget],
      rules: [{ path: "/v1", protocols: ["openai-chat"], auth: ["bearer"] }],
    }] : adapters)
    calls.push({ url: request.url, auth: request.headers.get("authorization") })
    return handle(request)
  } })
})

afterEach(async () => {
  await server.stop(true)
  if (originalSocket) process.env.RAWROUTE_BRIDGE_SOCKET = originalSocket
  else delete process.env.RAWROUTE_BRIDGE_SOCKET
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

    await GET(new Request("http://rawroute.test/account"), { providerId: first.provider.id, apiKeyId: first.apiKey.id })
    await GET(new Request("http://rawroute.test/account"), { providerId: first.provider.id, apiKeyId: second.id })

    const firstCalls = calls.filter((call) => call.auth === "Bearer kn-distinct-first")
    const secondCalls = calls.filter((call) => call.auth === "Bearer kn-distinct-second")
    expect(firstCalls.length).toBe(1)
    expect(secondCalls.length).toBe(1)
    expect(firstCalls.every((call) => call.url === "http://localhost/v1/account")).toBe(true)
    expect(secondCalls.every((call) => call.url === "http://localhost/v1/account")).toBe(true)
    expect(calls.some((call) => call.auth === "Bearer kn-distinct-first" || call.auth === "Bearer kn-distinct-second")).toBe(true)
  })
})

test("wrong workspace, deleted key, deleted provider and ineligible provider make no calls", async () => {
  await runInWorkspace(workspace, async () => {
    const first = await createKenariKey("wrong-workspace", "kn-wrong-workspace")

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
  handle = () => success({ plan: secret })
  await runInWorkspace(workspace, async () => {
    const { provider, apiKey } = await createKenariKey("echo", secret)
    const response = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).not.toContain(secret)
    const body = JSON.parse(text)
    expect(body.status).toBe("error")
  })
})

test("disabled or unreachable bridge never dispatches a key", async () => {
  await runInWorkspace(workspace, async () => {
    const { provider, apiKey } = await createKenariKey("disabled", "private-key")
    for (const socket of ["", "/tmp/missing-" + crypto.randomUUID()]) {
      process.env.RAWROUTE_BRIDGE_SOCKET = socket
      const response = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
      expect((await response.json()).status).toBe("unsupported")
    }
    expect(calls).toHaveLength(0)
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
    const response = await GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
    const body = await response.json()
    expect(body.status).toBe("unsupported")
    expect(calls).toHaveLength(0)
  })
})

test("deletion during upstream wait does not abort the already-dispatched read", async () => {
  const resolvers: Array<() => void> = []
  handle = async () => {
    await new Promise<void>((resolve) => resolvers.push(resolve))
    return success({ available: 2, currency: "IDR" })
  }
  await runInWorkspace(workspace, async () => {
    const { provider, apiKey } = await createKenariKey("race", "kn-delete-race")
    const pending = GET(new Request("http://rawroute.test/account"), { providerId: provider.id, apiKeyId: apiKey.id })
    while (resolvers.length < 1) await new Promise((resolve) => setTimeout(resolve, 1))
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
  handle = async request => {
    calls.push(request.headers.get("authorization") ?? "")
    started?.()
    await hold
    return success({ windows: [{ label: "Free", percent: 5 }] })
  }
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
  expect(calls).toHaveLength(0)
})

test("Token Harbor upstream rejection returns a sanitized dashboard error state", async () => {
  handle = () => Response.json({ message: "Verify the account email" }, { status: 502 })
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


test("a catalog-only match requires an explicit matching destination before dispatch", async () => {
  await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({ name: "Proxy", prefix: "proxy", baseUrl: "https://proxy.test/v1", protocol: "openai-chat", authType: "bearer", headers: {}, enabled: true })
    const apiKey = await upsertProviderApiKey(provider.id, { name: "key", key: "proxy-secret" })
    await applyCatalog(provider.id, { action: "link", providerId: "kenari", autoEnable: false }, [])
    const params = { providerId: provider.id, apiKeyId: apiKey.id }
    const url = "http://rawroute.test/account"
    const { confirmation } = await (await GET(new Request(url), params)).json()
    expect(confirmation).toEqual({ id: "kenari", hostname: "kenari.id", revision: expect.any(String) })
    await POST(new Request(url, { method: "POST", body: JSON.stringify({ ...confirmation, id: "other" }) }), params)
    expect(calls).toHaveLength(0)
    const response = await POST(new Request(url, { method: "POST", body: JSON.stringify(confirmation) }), params)
    expect((await response.json()).status).toBe("supported")
    expect(calls).toHaveLength(1)
    await upsertProviderApiKey(provider.id, { originalId: apiKey.id, name: "key", key: "replacement-key" })
    const stale = await POST(new Request(url, { method: "POST", body: JSON.stringify(confirmation) }), params)
    expect((await stale.json()).confirmation.revision).not.toBe(confirmation.revision)
    expect(calls).toHaveLength(1)
  })
})

test("bridge-owned credentials use a trusted workspace and key reference without forwarding the inference secret", async () => {
  await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({ name: "Managed", prefix: "managed", baseUrl: "https://managed.test/v1", protocol: "openai-chat", authType: "bearer", headers: {}, enabled: true })
    const secret = "synthetic-inference-secret"
    const apiKey = await upsertProviderApiKey(provider.id, { name: "one", key: secret })
    const other = await upsertProviderApiKey(provider.id, { name: "two", key: "other-secret" })
    managementTarget = { providerId: provider.id, apiKeyId: apiKey.id }
    const request = new Request("http://rawroute.test/account", { headers: { "X-Workspace-Id": "forged", "X-Key-Id": "forged" } })
    const ignored = await GET(request, { ...managementTarget, apiKeyId: other.id })
    expect((await ignored.json()).status).toBe("unsupported")
    expect(calls).toHaveLength(0)
    let sent: Headers | undefined
    handle = req => {
      sent = req.headers
      return success({ currency: "USD", available: 12.5, usageScope: "organization" })
    }
    const response = await GET(request, managementTarget)
    expect((await response.json()).account.available).toBe("12.50 USD")
    expect(sent?.has("authorization")).toBe(false)
    expect(sent?.get("X-Key-Digest")).toBe(Bun.SHA256.hash(secret, "hex"))
    expect(sent?.get("X-Workspace-Id")).toBe(DEFAULT_WORKSPACE_ID)
    expect(sent?.get("X-Provider-Id")).toBe(provider.id)
    expect(sent?.get("X-Key-Id")).toBe(apiKey.id)
  })
})
