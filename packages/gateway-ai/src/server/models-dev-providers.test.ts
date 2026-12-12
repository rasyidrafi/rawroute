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
