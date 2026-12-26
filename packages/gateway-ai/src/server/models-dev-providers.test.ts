import { describe, expect, test } from "bun:test"
import { createModelsDevCatalogClient } from "./models-dev"

describe("models.dev provider catalog", () => {
  test("shares the cached fetch with model lookup and counts valid models", async () => {
    let requests = 0
    const client = createModelsDevCatalogClient({ fetchFn: async () => {
      requests++
      return Response.json({
        alpha: { name: "Alpha", models: { one: { name: "One" }, two: {}, bad: null } },
        beta: { models: { three: {} } },
        empty: { name: "Empty", models: {} },
      })
    } })
    expect(await client.getProviders()).toEqual([{ id: "alpha", name: "Alpha", count: 2 }, { id: "beta", name: "beta", count: 1 }])
    expect((await client.getModels()).map(model => model.id)).toEqual(["alpha/one", "alpha/two", "beta/three"])
    const selected = await client.getModels(undefined, "alpha")
    expect(selected.map(model => model.id)).toEqual(["alpha/one", "alpha/two"])
    selected.pop()
    expect(await client.getModels("alpha", "alpha")).toHaveLength(2)
    expect(await client.getModels(undefined, "missing")).toEqual([])
    expect(requests).toBe(1)
    client.clear()
    await client.getProviders()
    expect(requests).toBe(2)
  })
})

test("context overrides replace their own side, preserving the opposite side and sparse editor rates", async () => {
  const cost = { text: {
    input: { price: 1, overrides: [
      { when: { context: { gte: 30 } }, price: 4 },
      { when: { context: { gt: 9 } }, price: 99 },
      { when: { context: { gte: 10 } }, cache: { read: 0 } },
    ] },
    output: { overrides: [{ when: { context: { gt: 19 } }, price: 3 }] },
  }, multipliers: [{ when: { speed: { equals: "fast" } }, factor: 2 }] }
  const client = createModelsDevCatalogClient({ fetchFn: async () => Response.json({ p: { models: { m: { cost } } } }) })
  const [model] = await client.getModels()
  expect(model.contextTiers.map(t => [t.thresholdTokens, t.inputMicrosPerMillion, t.outputMicrosPerMillion])).toEqual([
    [10, 1_000_000, 0], [20, 1_000_000, 3_000_000], [30, 4_000_000, 3_000_000],
  ])
  expect(model.pricingInput?.contextTiers.map(t => t.cacheReadMicrosPerMillion)).toEqual([0, 0, undefined])
  expect(model.pricingInput?.serviceTiers[0].contextTiers.map(t => t.outputMicrosPerMillion)).toEqual([undefined, 6_000_000, 6_000_000])
  expect(model.serviceTiers?.[0].contextTiers[0].outputMicrosPerMillion).toBe(0)
})

test("bridge adds only Bynara and shares concurrent loads", async () => {
  let calls = 0
  const client = createModelsDevCatalogClient({ bridgeUrl: "http://bridge:3000", fetchFn: async url => {
    calls++
    if (String(url).startsWith("https://models.dev")) return Response.json({ alpha: { models: { one: {} } } })
    expect(String(url)).toBe("http://bridge:3000/experimental/v2.0/api.json")
    return Response.json({ alpha: { models: {} }, bynara: { id: "bynara", name: "NaraRouter", x_catalog: { scope: "provider", stale_until: "2099-01-01T00:00:00Z" }, models: { sol: {} } } })
  } })
  const [providers, models] = await Promise.all([client.getProviders(), client.getModels()])
  expect(providers.map(p => p.name)).toEqual(["alpha", "NaraRouter"])
  expect(models.map(m => m.id)).toEqual(["alpha/one", "bynara/sol"])
  expect(calls).toBe(2)
})

test("bridge failure leaves upstream intact", async () => {
  const client = createModelsDevCatalogClient({ bridgeUrl: "http://bridge", fetchFn: async url => {
    if (String(url).startsWith("http://bridge")) throw new Error("offline")
    return Response.json({ alpha: { models: { one: {} } } })
  } })
  expect((await client.getModel("alpha/one"))?.id).toBe("alpha/one")
})

test("catalog merge rejects unscoped, private and stale snapshots", async () => {
  for (const metadata of [undefined, { scope: "key", stale_until: "2099-01-01T00:00:00Z" },
    { scope: "account", stale_until: "2099-01-01T00:00:00Z" }, { scope: "provider", stale_until: "2000-01-01T00:00:00Z" }]) {
    const client = createModelsDevCatalogClient({ bridgeUrl: "http://bridge", fetchFn: async url =>
      Response.json(String(url).startsWith("http://bridge")
        ? { bynara: { id: "bynara", x_catalog: metadata, models: { private: {} } } }
        : { alpha: { models: { one: {} } } }) })
    expect((await client.getModels()).map(model => model.id)).toEqual(["alpha/one"])
  }
})

test("Kenari union preserves upstream metadata, exact IDs, and the list price on an already discounted model", async () => {
  let online = true
  const upstream = { kenari: { name: "Kenari", models: {
    sale: { name: "Original name", family: "family", limit: { context: 8192 }, cost: { text: { input: { price: 1 } } } },
    original: { name: "Only upstream" },
  } } }
  const overlay = { kenari: { id: "kenari", x_catalog: { scope: "provider", stale_until: "2099-01-01T00:00:00Z" }, models: {
    sale: { name: "Alias", cost: { text: { input: { price: 1, cache: { write: 3 } }, output: { price: 4 } } },
      x_promotion: { ends_at: "2098-01-01T00:00:00Z", list: { input: 2, output: 8, cache_write: 6 }, discount_percent: { input: 50, output: 50, cache_write: 50 } } },
    extra: { name: "Only bridge" },
  } } }
  const client = createModelsDevCatalogClient({ bridgeUrl: "http://bridge", fetchFn: async url =>
    Response.json(String(url).startsWith("http://bridge") ? online ? overlay : {} : upstream) })
  expect((await client.getModels("kenari")).map(model => model.id)).toEqual(["kenari/extra", "kenari/original", "kenari/sale"])
  expect(await client.getModel("kenari/sale")).toMatchObject({
    name: "Original name", family: "family", contextLimit: 8192,
    pricing: { inputMicrosPerMillion: 1_000_000, cacheCreationMicrosPerMillion: 3_000_000 },
    promotion: { discounts: { input: 50, cache_write: 50 }, list: { inputMicrosPerMillion: 2_000_000, cacheCreationMicrosPerMillion: 6_000_000 } },
  })
  online = false
  client.clear()
  expect((await client.getModels()).map(model => model.id)).toEqual(["kenari/original", "kenari/sale"])
  await expect(client.getModels("kenari")).rejects.toThrow("incomplete")
  await expect(client.getModels("kenari", "kenari")).rejects.toThrow("incomplete")
  expect(await client.getModels(undefined, "kenari")).toHaveLength(2)
  const disabled = createModelsDevCatalogClient({ fetchFn: async () => Response.json(upstream) })
  expect(await disabled.getModels("kenari")).toHaveLength(2)
})

test("unpriced temporary offers expire without persisting free schedules or losing upstream tiers", async () => {
  const upstream = { openrouter: { models: { rich: { cost: { text: {
    input: { price: 2, overrides: [{ when: { context: { gte: 100 } }, price: 4 }] }, output: { price: 8 },
  } } } } } }
  const x_catalog = { scope: "provider", stale_until: "2099-01-01T00:00:00Z" }
  const cost = { text: { input: { price: 0 }, output: { price: 0 } } }
  const condition = { x_openrouter: { pricing: { overrides: [{ utc_start: 100 }] } } }
  const bridge = {
    tokenharbor: { id: "tokenharbor", x_catalog, models: {
      active: { cost, x_offer: { kind: "free", ends_at: "2098-01-01T00:00:00Z" } },
      ended: { cost, x_offer: { kind: "free", ends_at: "2000-01-01T00:00:00Z" } },
    } },
    openrouter: { id: "openrouter", x_catalog, models: { rich: { cost }, additional: { cost, ...condition } } },
    longcat: { id: "longcat", x_catalog, models: { limited: { x_offer: { kind: "discount" } } } },
  }
  const client = createModelsDevCatalogClient({ bridgeUrl: "http://bridge", fetchFn: async url =>
    Response.json(String(url).startsWith("http://bridge") ? bridge : upstream) })
  expect((await client.getModel("tokenharbor/active"))?.offer?.kind).toBe("free")
  expect((await client.getModel("tokenharbor/active"))?.pricingInput).toBeUndefined()
  expect((await client.getModel("tokenharbor/ended"))?.offer).toBeUndefined()
  expect((await client.getModel("tokenharbor/ended"))?.pricingInput?.pricing).toEqual({})
  expect((await client.getModel("longcat/limited"))?.offer?.kind).toBe("discount")
  expect((await client.getModel("openrouter/rich"))?.contextTiers[0].inputMicrosPerMillion).toBe(4_000_000)
  expect((await client.getModel("openrouter/additional"))?.pricingInput?.pricing).toEqual({})
})

test("preserves missing cache rates, honors explicit zeroes, and excludes batch-only additions", async () => {
  const upstream = { tokenharbor: { models: { fast: { cost: { text: {
    input: { price: 10, cache: { read: 0.4, write: 20 } }, output: { price: 30 },
  } } } } } }
  const x_catalog = { scope: "provider", stale_until: "2099-01-01T00:00:00Z" }
  const bridge = {
    tokenharbor: { id: "tokenharbor", x_catalog, models: {
      fast: { cost: { text: { input: { price: 9, cache: { read: 0 } }, output: { price: 25 } } } },
    } },
    openrouter: { id: "openrouter", x_catalog, models: { chat: { type: "chat" }, batch: { type: "batch" } } },
  }
  const client = createModelsDevCatalogClient({ bridgeUrl: "http://bridge", fetchFn: async url =>
    Response.json(String(url).startsWith("http://bridge") ? bridge : upstream) })
  expect((await client.getModel("tokenharbor/fast"))?.pricing).toEqual({
    inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 25_000_000,
    cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 20_000_000,
  })
  expect(await client.getModel("openrouter/batch")).toBeUndefined()
  expect(await client.getModel("openrouter/chat")).toBeDefined()
})

test("Nous Portal links namespaced IDs and keeps conditional rates out of flat pricing", async () => {
  const cost = { text: { input: { price: 2 }, output: { price: 4 } } }
  const nous = { id: "nous", name: "Nous Portal",
    x_catalog: { scope: "provider", stale_until: "2099-01-01T00:00:00Z" },
    models: { "publisher/chat": { cost }, tiered: { cost, x_nous: { pricing: { overrides: [{}] } } } },
  }
  const client = createModelsDevCatalogClient({ bridgeUrl: "http://bridge", fetchFn: async url =>
    Response.json(String(url).startsWith("http://bridge") ? { nous } : {}) })
  expect(await client.getProviders()).toEqual([{ id: "nous", name: "Nous Portal", count: 2 }])
  expect((await client.getModels("nous")).length).toBe(2)
  expect((await client.getModel("nous/publisher/chat"))?.pricing?.inputMicrosPerMillion).toBe(2_000_000)
  expect((await client.getModel("nous/tiered"))?.pricingInput?.pricing).toEqual({})
})

test("TokenRouter official rates win across the exact-ID union, including free and discounted models", async () => {
  const cost = { text: { input: { price: 8, cache: { read: 1 } }, output: { price: 24 } } }
  const upstream = { tokenrouter: { name: "Old", models: {
    old: {}, "vendor/id": { name: "Readable", family: "family", cost, limit: { context: 100 } }, free: { cost },
  } } }
  const stale_until = "2099-01-01T00:00:00Z"
  const tokenrouter = { id: "tokenrouter", name: "TokenRouter", x_catalog: { scope: "provider", stale_until },
    models: { fresh: {}, "vendor/id": { name: "vendor/id", limit: { context: 200 },
      cost: { text: { input: { price: 4 }, output: { price: 12 } } },
      x_offer: { kind: "discount", list: { input: 8, output: 24 }, discount_percent: { input: 50, output: 50 } } },
      free: { x_offer: { kind: "free" }, cost: { text: { input: { price: 0, cache: { read: 0 } }, output: { price: 0 } } } },
    } }
  const client = createModelsDevCatalogClient({ bridgeUrl: "http://bridge", fetchFn: async url =>
    Response.json(String(url).startsWith("http://bridge") ? { tokenrouter } : upstream) })
  expect(await client.getProviders()).toEqual([{ id: "tokenrouter", name: "TokenRouter", count: 4 }])
  expect(await client.getModel("tokenrouter/vendor/id")).toMatchObject({
    name: "Readable", family: "family", contextLimit: 200,
    pricing: { inputMicrosPerMillion: 4_000_000, outputMicrosPerMillion: 12_000_000, cacheReadMicrosPerMillion: 1_000_000 },
    offer: { kind: "discount", staleAt: stale_until, discounts: { input: 50 }, list: { inputMicrosPerMillion: 8_000_000 } },
  })
  expect(await client.getModel("tokenrouter/free")).toMatchObject({ offer: { kind: "free" },
    pricingInput: { pricing: { inputMicrosPerMillion: 0, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0 } } })
})
