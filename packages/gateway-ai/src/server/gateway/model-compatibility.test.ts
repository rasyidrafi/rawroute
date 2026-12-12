import { expect, test } from "bun:test"
import type { Protocol } from "../../contracts/domain"
import type { ResolvedGatewayModel } from "./model-resolution"
import { prepareProviderRequest } from "./transport"

const model = {
  upstreamModel: "gpt-6.3-astra",
  upstreamProtocol: "openai-responses",
  pricingGatewayModelId: "gateway-model",
  modelName: "Gateway model",
  providerPrefix: "arbitrary-prefix",
  promptCacheKey: false,
  reasoningSummaries: false,
  upstream: {
    baseUrl: "https://ccs.halotec.my.id/v1",
    protocol: "openai-responses",
    authType: "none",
    headers: {},
    apiKeys: [],
    codex: false,
  },
} satisfies ResolvedGatewayModel

function prepare(payload: Record<string, unknown>, client: Protocol, target: ResolvedGatewayModel = model) {
  const body = new TextEncoder().encode(JSON.stringify({ model: "gateway-model", ...payload }))
  return JSON.parse(new TextDecoder().decode(prepareProviderRequest(body, target, client).body))
}

test("normalizes a native Responses request after model defaults", () => {
  const input = [{ role: "system", content: "System" }, { role: "user", content: "Hello" }]
  const target = { ...model, requestDefaults: { payload: { reasoning: { effort: "none", summary: "auto" } } } }
  expect(prepare({ input }, "openai-responses", target)).toEqual({
    model: model.upstreamModel,
    input: [{ role: "developer", content: "System" }, input[1]],
    reasoning: { effort: "low", summary: "auto" },
  })

  const otherProvider = { ...target, upstream: { ...model.upstream, baseUrl: "https://ccs.halotec.my.id.example" } }
  expect(prepare({ input }, "openai-responses", otherProvider)).toEqual({
    model: model.upstreamModel,
    input,
    reasoning: { effort: "none", summary: "auto" },
  })
})

test("normalizes messages and effort produced by Chat Completions conversion", () => {
  expect(prepare({
    messages: [{ role: "system", content: "System" }, { role: "user", content: "Hello" }],
    reasoning_effort: "none",
  }, "openai-chat")).toEqual({
    model: model.upstreamModel,
    input: [{ type: "message", role: "developer", content: "System" }, { type: "message", role: "user", content: "Hello" }],
    reasoning: { effort: "low" },
  })
})

test("normalizes the final override after Anthropic conversion and preserves instructions", () => {
  const target = { ...model, reasoningEffort: "none", customPayload: { reasoning: { summary: "auto", effort: "high" } } }
  expect(prepare({
    system: "System",
    messages: [{ role: "user", content: "Hello" }],
    max_tokens: 500,
  }, "anthropic-messages", target)).toEqual({
    model: model.upstreamModel,
    input: [{ type: "message", role: "user", content: "Hello" }],
    instructions: "System",
    max_output_tokens: 500,
    reasoning: { effort: "low", summary: "auto" },
  })
})

test.each([
  ["gpt-6-astra", "low"],
  ["gpt-6-luna", "none"],
  ["gpt-6.1-sol", "low"],
  ["gpt-6.1-terra", "none"],
  ["gpt-6.2-astra", "low"],
  ["gpt-6.2-sol", "low"],
  ["gpt-6.3-astra", "low"],
] as const)("applies the verified Halotec policy for %s and preserves cache and tier", (upstreamModel, effort) => {
  const target = { ...model, upstreamModel }
  const request = {
    input: [{ role: "system", content: "Instructions" }, { role: "user", content: "Hello" }],
    reasoning: { effort: "none", summary: "auto" },
    service_tier: "priority",
    prompt_cache_key: "stable-session",
    stream: true,
  }
  expect(prepare(request, "openai-responses", target)).toEqual({
    ...request, model: upstreamModel,
    input: [{ role: "developer", content: "Instructions" }, request.input[1]],
    reasoning: { effort, summary: "auto" },
  })
})
