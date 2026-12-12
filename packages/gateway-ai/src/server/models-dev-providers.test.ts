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
    expect(requests).toBe(1)
    client.clear()
    await client.getProviders()
    expect(requests).toBe(2)
  })
})

test("bridge adds only Bynara and shares concurrent loads", async () => {
  let calls = 0
  const client = createModelsDevCatalogClient({ bridgeUrl: "http://bridge:3000", fetchFn: async url => {
    calls++
    if (String(url).startsWith("https://models.dev")) return Response.json({ alpha: { models: { one: {} } } })
    expect(String(url)).toBe("http://bridge:3000/experimental/v2.0/api.json")
    return Response.json({ alpha: { models: {} }, bynara: { name: "NaraRouter", models: { sol: {} } } })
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
