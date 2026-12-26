import { beforeEach, expect, mock, test } from "bun:test"

let provider: Record<string, unknown> | undefined
let offline = false
const calls: unknown[][] = []
mock.module("./store", () => ({
  getProvider: async () => provider,
  applyCatalog: async (...args: unknown[]) => { calls.push(args); return { added: 1, matched: 0, custom: 0, conflicts: 0 } },
}))
mock.module("./models-dev", () => ({
  clearModelsDevCanonicalCache: () => {},
  getModelsDevProviders: async () => { if (offline) throw new Error("offline"); return [{ id: "alpha", name: "Alpha", count: 1 }] },
  getModelsDevCanonicalModels: async (writingProvider?: string, providerId?: string) => {
    if (offline) throw new Error("offline")
    if (writingProvider === "beta") throw new Error("incomplete")
    return [{ id: "alpha/a", provider: "alpha" }, { id: "beta/b", provider: "beta" }].filter(model => !providerId || model.provider === providerId)
  },
}))
const { GET, POST } = await import("./routes/api/admin/providers/by-provider/catalog/index")
const params = { providerId: "local" }
const request = (body: unknown) => new Request("http://localhost", { method: "POST", body: JSON.stringify(body) })

beforeEach(() => { provider = { id: "local", prefix: "local", catalogLink: { providerId: "alpha", autoEnable: false, autoDelete: false, lastSyncedAt: "now" } }; offline = false; calls.length = 0 })

test("GET retains the link when the catalog is offline", async () => {
  offline = true
  const response = await GET(new Request("http://localhost"), params)
  expect(await response.json()).toEqual({ providers: [], link: provider!.catalogLink })
})

test("sync selects the linked provider and unlink works offline", async () => {
  expect((await POST(request({ action: "sync" }), params)).status).toBe(200)
  expect(calls[0]).toEqual(["local", { action: "sync", providerId: "alpha", autoEnable: false, autoDelete: false }, [{ id: "alpha/a", provider: "alpha" }]])
  offline = true
  expect((await POST(request({ action: "unlink" }), params)).status).toBe(200)
  expect(calls[1]).toEqual(["local", { action: "unlink" }, []])
})

test("settings and sync use saved auto-delete without fetching for settings", async () => {
  provider = { id: "local", prefix: "local", catalogLink: { providerId: "alpha", autoEnable: true, autoDelete: true, lastSyncedAt: "now" } }
  offline = true
  expect((await POST(request({ action: "settings", autoEnable: false, autoDelete: true }), params)).status).toBe(200)
  expect(calls[0]).toEqual(["local", { action: "settings", autoEnable: false, autoDelete: true }, []])
  offline = false
  expect((await POST(request({ action: "sync" }), params)).status).toBe(200)
  expect(calls[1]).toEqual(["local", { action: "sync", providerId: "alpha", autoEnable: true, autoDelete: true }, [{ id: "alpha/a", provider: "alpha" }]])
})

test("prune checks the current catalog and rejects malformed settings", async () => {
  expect((await POST(request({ action: "prune" }), params)).status).toBe(200)
  expect(calls[0]).toEqual(["local", { action: "prune" }, [{ id: "alpha/a", provider: "alpha" }]])
  expect((await POST(request({ action: "settings", autoEnable: true }), params)).status).toBe(400)
  expect((await POST(request({ action: "settings", autoEnable: true, autoDelete: true, extra: true }), params)).status).toBe(400)
  expect((await POST(request({ action: "link", providerId: "alpha", autoEnable: false, autoDelete: "yes" }), params)).status).toBe(400)
  expect((await POST(request({ action: "link", providerId: "alpha", autoEnable: false, autoDelete: true }), params)).status).toBe(200)
  expect(calls[1][1]).toMatchObject({ action: "link", autoDelete: true })
  provider = { id: "local", prefix: "local" }
  expect((await POST(request({ action: "settings", autoEnable: true, autoDelete: true }), params)).status).toBe(400)
  expect((await POST(request({ action: "prune" }), params)).status).toBe(400)
})

test("rejects invalid actions and accepts Codex catalog links", async () => {
  expect((await POST(request({ action: "link", providerId: "alpha", autoEnable: "yes" }), params)).status).toBe(400)
  expect((await POST(request({ action: "link", providerId: "unknown", autoEnable: false }), params)).status).toBe(400)
  provider = { id: "codex", prefix: "codex" }
  expect(calls).toEqual([])
  expect((await GET(new Request("http://localhost"), params)).status).toBe(200)
  expect((await POST(request({ action: "link", providerId: "alpha", autoEnable: false }), params)).status).toBe(200)
  expect(calls).toHaveLength(1)
})

test("upstream fallback allows a preview but blocks an initial link with incomplete prices", async () => {
  provider = { id: "local", prefix: "local" }
  const input = { providerId: "beta", autoEnable: false }
  expect((await POST(request({ ...input, action: "preview" }), params)).status).toBe(200)
  expect((await POST(request({ ...input, action: "link" }), params)).status).toBe(400)
  expect(calls).toHaveLength(1)
  expect(calls[0][1]).toMatchObject({ action: "preview" })
})
