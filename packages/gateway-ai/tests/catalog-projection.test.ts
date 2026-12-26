import { expect, test } from "bun:test"
import { catalogLiteLlmModelInfo, routingModelCatalog } from "../src/contracts/catalog"
import type { Model, ModelAlias, Provider, SharedModelView } from "../src/contracts/domain"

const createdAt = "2025-01-01T00:00:00Z"
const providers = [
  { id: "p", prefix: "chat", enabled: true, protocol: "openai-chat" },
  { id: "r", prefix: "responses", enabled: true, protocol: "openai-responses" },
] as Provider[]
const model = (id: string, gatewayModelId: string, providerId = "p"): Model =>
  ({ id, gatewayModelId, providerId, upstreamModel: id, enabled: true, name: "", createdAt })
const alias = (id: string, targetModelId: string): ModelAlias => ({ id, alias: id, targetModelId, name: "", createdAt })

test("routing uses the last document or gateway match and keeps shared availability independent", () => {
  const models = [model("doc", "x"), { ...model("x", "y", "r"), enabled: false }]
  const aliases = [alias("a", "doc"), alias("b", "x"), { ...alias("s", "x"), sharedModelId: "grant" }]
  const combo = { id: "c", combo: "c", name: "", createdAt, members: [{ modelId: "b" }, { modelId: "s" }] }
  const share = { id: "grant", status: "active" } as SharedModelView
  const rows = routingModelCatalog(providers, models, aliases, [combo], [share])
  expect(rows.slice(0, 2)).toEqual(routingModelCatalog(providers, models))
  expect(rows.slice(2).map(row => [row.id, row.available, row.owned_by])).toEqual([
    ["a", true, "chat"], ["b", false, "responses"], ["s", true, "responses"], ["c", true, "rawroute"],
  ])
  expect(rows[3]?.unavailableReason).toBe("Target model unavailable")
  expect(rows[4]).not.toHaveProperty("unavailableReason")
})

test("LiteLLM aliases use only the first eligible gateway match even when it is non-chat", () => {
  const aliases = [alias("a", "x"), alias("b", "y"), alias("c", "first"), alias("d", "y")]
  const models = [model("other", "x", "r"), model("chat", "x"), model("first", "y"), model("second", "y")]
  const direct = catalogLiteLlmModelInfo(providers, models)
  expect(direct.map(row => row.model_name)).toEqual(["x", "y", "y"])
  for (const padding of [0, 20]) {
    const extra = Array.from({ length: padding }, (_, i) => model(`doc${i}`, `extra${i}`, "r"))
    const rows = catalogLiteLlmModelInfo(providers, [...models, ...extra], aliases)
    expect(rows.slice(0, 3)).toEqual(direct)
    expect(rows.slice(3).map(row => [row.model_name, row.litellm_params.model])).toEqual([["b", "first"], ["d", "first"]])
  }
})
