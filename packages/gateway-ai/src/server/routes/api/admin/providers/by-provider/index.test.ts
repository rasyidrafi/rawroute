import { afterEach, expect, mock, spyOn, test } from "bun:test"
import type { Model, Provider, ProviderApiKey } from "../../../../../../contracts/domain"
import * as store from "../../../../../store"
import * as pricing from "../../../../../model-pricing"
import * as shares from "../../../../../model-shares"
import { GET } from "./index"

afterEach(() => mock.restore())

const request = new Request("http://localhost/api/admin/providers/p")
const params = { providerId: "p" }

test("missing providers return 404 without reading credentials or models", async () => {
  spyOn(store, "getProvider").mockResolvedValue(undefined)
  const keys = spyOn(store, "listProviderApiKeys").mockResolvedValue([])
  const models = spyOn(store, "listProviderModels").mockResolvedValue([])
  expect((await GET(request, params)).status).toBe(404)
  expect(keys).not.toHaveBeenCalled()
  expect(models).not.toHaveBeenCalled()
})

test("provider detail masks keys and batches ordered blockers only for removable models", async () => {
  const keys = [{ key: "secret" }, { key: "" }] as ProviderApiKey[]
  const models = [
    { id: "one", gatewayModelId: "a", source: "linked", linked: { listed: false }, unprefixed: true },
    { id: "two", gatewayModelId: "b", source: "custom" },
    { id: "three", gatewayModelId: "c", source: "discovered", discovery: { stale: true, accountIds: [] } },
  ] as Model[]
  spyOn(store, "getProvider").mockResolvedValue({ id: "p", prefix: "p" } as Provider)
  spyOn(store, "listProviderApiKeys").mockResolvedValue(keys)
  const listModels = spyOn(store, "listProviderModels").mockResolvedValue(models)
  spyOn(pricing, "listActiveModelPriceSummaries").mockResolvedValue({})
  const aliases = spyOn(store, "listAliases").mockResolvedValue([
    { id: "x", alias: "alias", name: "x", targetModelId: "a", createdAt: "" },
  ])
  const combos = spyOn(store, "listCombos").mockResolvedValue([
    { id: "y", combo: "combo", name: "y", members: [{ modelId: "a" }, { modelId: "a" }], createdAt: "" },
  ])
  const grants = spyOn(shares, "activeShareRecipients").mockResolvedValue(new Map([["one", ["Team"]]]))

  const result = await (await GET(request, params)).json()
  expect(result.apiKeys).toEqual([{ key: "__unchanged__" }, { key: "" }])
  expect(keys[0].key).toBe("secret")
  expect(result.models[0]).not.toHaveProperty("unprefixed")
  expect(result.models[0].removalBlockers).toEqual(["alias", "combo", "workspace Team"])
  expect(result.models[1]).not.toHaveProperty("removalBlockers")
  expect(result.models[2].removalBlockers).toEqual([])
  expect(models[0]).not.toHaveProperty("removalBlockers")
  listModels.mockResolvedValue([models[1]])
  await GET(request, params)
  expect(aliases).toHaveBeenCalledTimes(1)
  expect(combos).toHaveBeenCalledTimes(1)
  expect(grants.mock.calls).toEqual([[new Set(["one", "three"])]])
})
