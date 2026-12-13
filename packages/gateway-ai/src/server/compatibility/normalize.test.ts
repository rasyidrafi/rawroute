import { expect, test } from "bun:test"
import { normalizeModelCompatibility, parseModelCompatibility } from "@zenmux/rosetta-ai/rawroute"

const target = {
  baseUrl: "https://CCS.HALOTEC.MY.ID:443/custom/v1/responses",
  model: "gpt-6.3-astra",
  protocol: "openai-responses",
} as const

const payload = {
  input: [
    { role: "system", content: [{ type: "input_text", text: "First" }] },
    { type: "item_reference", id: "msg_1", role: "system" },
    { type: "function_call_output", call_id: "call_1", output: { role: "system" } },
    { type: null, role: "system", content: "Unknown item" },
    { type: "message", role: "system", content: "Second" },
    { role: "user", content: "Hello" },
  ],
  reasoning: { effort: "none", summary: "auto" },
  instructions: "Keep instructions",
  metadata: { role: "system", effort: "none" },
}

test("normalizes only top-level Responses messages and the configured reasoning effort", () => {
  const result = normalizeModelCompatibility(payload, target)
  expect(result).toEqual({
    ...payload,
    input: payload.input.map((item, index) => index === 0 || index === 4 ? { ...item, role: "developer" } : item),
    reasoning: { effort: "low", summary: "auto" },
  })
  expect(payload.input[0]?.role).toBe("system")
  expect(payload.reasoning.effort).toBe("none")
  const textInput = { input: "plain text", reasoning: { effort: "medium" } }
  expect(normalizeModelCompatibility(textInput, target)).toEqual(textInput)
  expect(normalizeModelCompatibility({}, target)).toEqual({})
})

test.each([
  { baseUrl: "https://ccs.halotec.my.id.example/v1" },
  { baseUrl: "https://sub.ccs.halotec.my.id/v1" },
  { baseUrl: "https://halotec.my.id/v1" },
  { baseUrl: "https://ccs.halotec.my.id@other.example/ccs.halotec.my.id" },
  { baseUrl: "invalid" },
  { baseUrl: undefined },
  { model: "GPT-6.3-ASTRA" },
  { model: "gpt-6.3-astra-other" },
  { protocol: "openai-chat" as const },
])("preserves payload for an unmatched target %j", override => {
  expect(normalizeModelCompatibility(payload, { ...target, ...override })).toBe(payload)
})

test("applies model-wide rules and lets an exact provider override individual rules", () => {
  const models = { [target.model]: { "openai-responses": { systemRole: "developer", reasoningEffort: { fallback: { none: "low" } } } } }
  const providers = {
    "ccs.halotec.my.id": { models: { [target.model]: { "openai-responses": { systemRole: "system" } } } },
  }
  const config = parseModelCompatibility({ version: 1, models, providers })
  models[target.model]["openai-responses"].reasoningEffort.fallback.none = "high"
  expect(Object.isFrozen(config)).toBe(true)
  expect(Object.isFrozen(config.models?.[target.model]?.["openai-responses"])).toBe(true)
  expect(Object.isFrozen(config.providers["ccs.halotec.my.id"]?.models[target.model]?.["openai-responses"])).toBe(true)

  expect(normalizeModelCompatibility(payload, target, config)).toEqual({
    ...payload,
    reasoning: { effort: "low", summary: "auto" },
  })
  const global = normalizeModelCompatibility(payload, { ...target, baseUrl: "https://other.example" }, config)
  expect(global).toEqual(normalizeModelCompatibility(payload, target))
})

test("uses the configured effort mapping without changing other fields", () => {
  const rules = { reasoningEffort: { fallback: { none: "medium" } } }
  const config = parseModelCompatibility({ version: 1, providers: {}, models: { [target.model]: { "openai-responses": rules } } })
  expect(normalizeModelCompatibility(payload, target, config)).toEqual({
    ...payload, reasoning: { effort: "medium", summary: "auto" },
  })
})

test.each([
  { version: 2, providers: {} },
  { version: 1, providers: {}, extra: {} },
  { version: 1, providers: { "https://ccs.halotec.my.id": { models: {} } } },
  { version: 1, providers: { "*.halotec.my.id": { models: {} } } },
  { version: 1, providers: { "ccs.halotec.my.id": { models: {}, extra: {} } } },
  { version: 1, providers: {}, models: { model: { "openai-reponses": {} } } },
  { version: 1, providers: {}, models: { model: { "openai-responses": { unknown: true } } } },
  { version: 1, providers: {}, models: { model: { "openai-responses": { reasoningEffort: { fallback: { none: "unknown" } } } } } },
])("rejects invalid compatibility data %j", data => {
  expect(() => parseModelCompatibility(data)).toThrow()
})
