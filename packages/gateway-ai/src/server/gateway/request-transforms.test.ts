import { expect, test } from "bun:test"
import { comboMemberRequest } from "@zenmux/rosetta-ai/rawroute"
import { normalizeComboCustomPayload, normalizeModelDefaultPayload } from "../../contracts/combo-reasoning"
import { prepareProviderRequest } from "./request-transforms"

const target = { upstreamModel: "ember", upstreamProtocol: "openai-responses" as const }
const filter = { op: "filter", path: "tools", where: { type: "namespace", name: "muse" }, field: "tools", remove: { name: { startsWith: "subagent_" } } }
const native = ["spawn", "status", "send_message", "wait", "read_result", "cancel"].map(name => ({ type: "function", name: `subagent_${name}` }))
const bash = { type: "function", name: "bash" }
const mcp = { type: "namespace", name: "t3-code", tools: [{ name: "delegate_task" }, { name: "subagent_wait" }] }
const input = { model: "alias", input: "subagent_spawn", tools: [{ type: "namespace", name: "muse", tools: [bash, ...native] }, mcp] }
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

test("model defaults, single-member alias and combo filter Muse tools without mutating fallback", () => {
  const payload = normalizeModelDefaultPayload({ $transforms: [filter], temperature: 0.2 })
  const member = { modelId: "ember", customPayload: normalizeComboCustomPayload({ $transforms: [filter], tools: input.tools }) }
  const attempt = comboMemberRequest(input, member)
  const expected = [{ type: "namespace", name: "muse", tools: [bash] }, mcp]
  for (const result of [
    prepareProviderRequest(encode(input), { ...target, requestDefaults: { payload } }, "openai-responses"),
    prepareProviderRequest(new TextEncoder().encode(attempt.body), { ...target, customPayload: attempt.customPayload }, "openai-responses"),
  ]) {
    expect(result.payload.tools).toEqual(expected)
    expect(result.payload.input).toBe("subagent_spawn")
    expect(JSON.parse(new TextDecoder().decode(result.body))).toEqual(result.payload)
    expect(result.payload).not.toHaveProperty("$transforms")
  }
  expect(prepareProviderRequest(encode(input), target, "openai-responses").payload.tools).toEqual(input.tools)
  expect(input.tools[0].tools).toHaveLength(7)
})

test("ordered conditional rules run model first then member, preserving static fields", () => {
  const payload = normalizeModelDefaultPayload({ temperature: 0.3, $transforms: [
    { op: "set", path: "metadata.note", value: "old" }, { op: "append", path: "tags", value: "b" },
    { op: "merge", path: "metadata", value: { label: "yes" } }, { op: "rename", path: "tags", to: "labels" },
  ] })
  const customPayload = normalizeComboCustomPayload({ $transforms: [
    { op: "replace", path: "metadata.note", from: "old", value: "new" },
    { op: "prepend", path: "labels", value: "a" }, { op: "delete", path: "metadata.label" },
    { op: "filter", path: "tools", remove: { name: "muse" }, when: { model: "alias" } },
    { op: "delete", path: "tools", when: { model: "other" } },
  ] })
  const result = prepareProviderRequest(encode(input), { ...target, requestDefaults: { payload }, customPayload }, "openai-responses")
  expect(result.payload).toMatchObject({ labels: ["a", "b"], metadata: { note: "new" }, temperature: 0.3, tools: [mcp] })
  expect(result.payload.metadata).not.toHaveProperty("label")
})

test("nested filters require every condition and prune only matching empty namespaces", () => {
  const member = { type: "function", name: "drop_me" }
  const kept = [null, { name: "drop_me" }, { ...member, type: "custom" }, bash]
  const namespace = { type: "namespace", name: "muse", tools: [member] }
  const other = { ...namespace, name: "other" }
  const tools = [namespace, other, { ...namespace, tools: [...Array(1000).fill(member), ...kept] }]
  const rule = { ...filter, remove: { name: { startsWith: "drop_" }, type: "function" } }
  const result = prepareProviderRequest(encode({ ...input, tools }), { ...target, aliasTransforms: [rule] }, "openai-responses")
  expect(result.payload.tools).toEqual([other, { ...namespace, tools: kept }])
})

test("both editors reject invalid, protected and unsafe transforms", () => {
  for (const normalize of [normalizeComboCustomPayload, normalizeModelDefaultPayload]) {
    for (const rule of [{ op: "eval", path: "tools" }, { ...filter, remove: {} }, { op: "rename", path: "tags", to: "model" }, ...["stream", "input", "messages", "extra_body.model", "a.__proto__.x", "constructor", "service_tier"].map(path => ({ op: "delete", path }))]) {
      expect(() => normalize({ $transforms: [rule] })).toThrow()
    }
  }
})
