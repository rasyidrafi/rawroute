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
  getModelsDevCanonicalModels: async (writingProvider?: string) => {
    if (offline) throw new Error("offline")
    if (writingProvider === "beta") throw new Error("incomplete")
    return [{ id: "alpha/a", provider: "alpha" }, { id: "beta/b", provider: "beta" }]
  },
}))
const { GET, POST } = await import("./routes/api/admin/providers/by-provider/catalog/index")
const params = { providerId: "local" }
const request = (body: unknown) => new Request("http://localhost", { method: "POST", body: JSON.stringify(body) })

beforeEach(() => { provider = { id: "local", prefix: "local", catalogLink: { providerId: "alpha", autoEnable: false, lastSyncedAt: "now" } }; offline = false; calls.length = 0 })

test("GET retains the link when the catalog is offline", async () => {
  offline = true
  const response = await GET(new Request("http://localhost"), params)
  expect(await response.json()).toEqual({ providers: [], link: provider!.catalogLink })
})

test("sync selects the linked provider and unlink works offline", async () => {
  expect((await POST(request({ action: "sync" }), params)).status).toBe(200)
  expect(calls[0]).toEqual(["local", { action: "sync", providerId: "alpha", autoEnable: false }, [{ id: "alpha/a", provider: "alpha" }]])
  offline = true
  expect((await POST(request({ action: "unlink" }), params)).status).toBe(200)
  expect(calls[1]).toEqual(["local", { action: "unlink" }, []])
})

test("rejects invalid actions and Codex providers", async () => {
  expect((await POST(request({ action: "link", providerId: "alpha", autoEnable: "yes" }), params)).status).toBe(400)
  expect((await POST(request({ action: "link", providerId: "unknown", autoEnable: false }), params)).status).toBe(400)
  provider = { id: "codex", prefix: "codex" }
  expect((await POST(request({ action: "unlink" }), params)).status).toBe(404)
  expect(calls).toEqual([])
})

test("upstream fallback allows a preview but blocks an initial link with incomplete prices", async () => {
  provider = { id: "local", prefix: "local" }
  const input = { providerId: "beta", autoEnable: false }
  expect((await POST(request({ ...input, action: "preview" }), params)).status).toBe(200)
  expect((await POST(request({ ...input, action: "link" }), params)).status).toBe(400)
  expect(calls).toHaveLength(1)
  expect(calls[0][1]).toMatchObject({ action: "preview" })
})
