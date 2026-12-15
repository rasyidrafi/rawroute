import { expect, test } from "bun:test"

import { catalogLiteLlmModelInfo, catalogModels, standardRealtimeModels } from "../../packages/gateway-ai/src/contracts/catalog"
import type { Model, ModelAlias, ModelCombo, Provider } from "../../packages/gateway-ai/src/contracts/domain"

const provider = { id: "p", prefix: "p", protocol: "openai-chat", enabled: true } as Provider
const model = { id: "p/model", providerId: "p", enabled: true, createdAt: "2026-01-01T00:00:00Z" } as Model
const alias: ModelAlias = {
  id: "alias-1",
  alias: "my-cool-model",
  name: "My Cool Model",
  targetModelId: "p/model",
  createdAt: "2026-01-01T00:00:00Z",
}

const combo: ModelCombo = {
  id: "combo-1",
  combo: "coding-fallback",
  name: "Coding fallback",
  members: ["p/model"].map(modelId => ({ modelId, reasoning: { mode: "inherit" as const } })),
  createdAt: "2026-01-01T00:00:00Z",
}

test("catalog excludes models whose provider is disabled or missing", () => {
  expect(catalogModels([{ ...provider, enabled: false }], [model])).toEqual([])
  expect(catalogModels([], [model])).toEqual([])
  expect(catalogModels([provider], [model])).toHaveLength(1)
})

test("catalog includes Codex models", () => {
  const codexProvider = { ...provider, id: "codex", prefix: "codex" }
  expect(catalogModels([codexProvider], [{ ...model, providerId: "codex", id: "codex/model", gatewayModelId: "codex/model" }])).toHaveLength(1)
})

test("confirmed catalog removals hide models, aliases and empty combos; partial discovery failures preserve availability", () => {
  const removed: Model = { ...model, source: "discovered", discovery: { stale: true, accountIds: [] } }
  expect(catalogModels([provider], [removed], [alias], [combo])).toEqual([])
  expect(catalogLiteLlmModelInfo([provider], [removed], [alias])).toEqual([])
  const uncertain: Model = { ...removed, discovery: { stale: true, accountIds: ["temporarily-unreachable-account"] } }
  expect(catalogModels([provider], [uncertain], [alias], [combo])).toHaveLength(3)
  const restored: Model = { ...removed, discovery: { stale: false, accountIds: ["active-account"] } }
  expect(catalogModels([provider], [restored], [alias], [combo])).toHaveLength(3)
})

test("catalog includes an alias that points at an enabled model", () => {
  expect(catalogModels([provider], [model], [alias])).toEqual([
    {
      id: "p/model",
      object: "model",
      created: 1767225600,
      owned_by: "p",
      protocol: "openai-chat",
    },
    {
      id: "my-cool-model",
      object: "model",
      created: 1767225600,
      owned_by: "p",
      protocol: "openai-chat",
    },
  ])
})

test("catalog excludes aliases whose target model is disabled, missing, or whose provider is disabled", () => {
  const disabledModel = { ...model, enabled: false }
  expect(catalogModels([provider], [disabledModel], [alias])).toEqual([])
  expect(catalogModels([provider], [], [alias])).toEqual([])
  expect(catalogModels([{ ...provider, enabled: false }], [model], [alias])).toEqual([])
})

test("catalog includes a combo with an available member", () => {
  expect(catalogModels([provider], [model], [], [combo]).map((entry) => entry.id)).toEqual(["p/model", "coding-fallback"])
})

test("LiteLLM catalog returns model discovery metadata", () => {
  expect(catalogLiteLlmModelInfo([provider], [{
    ...model,
    upstreamModel: "upstream/model",
  }])).toEqual([{
    model_name: "p/model",
    litellm_params: { model: "upstream/model" },
    model_info: {
      id: "p/model",
      db_model: false,
      mode: "chat",
    },
  }])
})

test("LiteLLM catalog includes chat-protocol aliases with the target's upstream model", () => {
  expect(catalogLiteLlmModelInfo([provider], [{
    ...model,
    upstreamModel: "upstream/model",
  }], [alias])).toEqual([
    {
      model_name: "p/model",
      litellm_params: { model: "upstream/model" },
      model_info: { id: "p/model", db_model: false, mode: "chat" },
    },
    {
      model_name: "my-cool-model",
      litellm_params: { model: "upstream/model" },
      model_info: { id: "my-cool-model", db_model: false, mode: "chat" },
    },
  ])
})

test("LiteLLM catalog excludes aliases whose target is not chat protocol", () => {
  const responsesProvider = { ...provider, protocol: "openai-responses" as const }
  const responsesModel = { ...model, upstreamModel: "responses-model" }
  expect(catalogLiteLlmModelInfo([responsesProvider], [responsesModel], [alias])).toEqual([])
})

test("LiteLLM catalog excludes models Junie cannot call through Chat Completions", () => {
  const incompatibleProviders = [
    { ...provider, id: "responses", prefix: "responses", protocol: "openai-responses" as const },
    { ...provider, id: "anthropic", prefix: "anthropic", protocol: "anthropic-messages" as const },
  ]
  const incompatibleModels = incompatibleProviders.map((incompatibleProvider) => ({
    ...model,
    id: `${incompatibleProvider.id}/model`,
    providerId: incompatibleProvider.id,
    upstreamModel: `${incompatibleProvider.protocol}-model`,
  }))

  expect(catalogLiteLlmModelInfo(incompatibleProviders, incompatibleModels)).toEqual([])
})

test("live sessions require an enabled Codex account and stay out of the text model list", () => {
  const codex = { ...provider, prefix: "codex", enabledApiKeyCount: 1, createdAt: model.createdAt }
  const direct = [...standardRealtimeModels, "skydive", "gpt-live-transcribe", "codex-transcribe", "codex-speech"].map(model => "codex/" + model)
  const all = ["codex/gpt-live-1.1-codex", ...direct]
  expect(catalogModels([codex], [])).toMatchObject(all.map(id => ({ id, protocol: id.startsWith("codex/codex-") ? "openai-audio" : "openai-realtime" })))
  expect(catalogModels([{ ...codex, enabledApiKeyCount: 0 }], [])).toEqual([])
  expect(catalogModels([codex], [{ ...model, gatewayModelId: "codex/gpt-live-1.1-codex", enabled: false }]).map(m => m.id)).toEqual(direct)
  const mapped = { ...model, upstreamModel: "gpt-live-1.1-codex" }
  expect(catalogModels([codex], [mapped], [alias], [combo]).map(m => m.id)).toEqual(all)
  expect(catalogLiteLlmModelInfo([codex], [mapped], [alias])).toEqual([])
})
