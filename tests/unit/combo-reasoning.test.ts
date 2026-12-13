import { describe, expect, test } from "bun:test"

import { applyComboMemberPolicy, applyReasoningOverride, comboMembers, memberPolicyConfigHash, normalizeComboCustomPayload, normalizeModelDefaultPayload, stripReasoningFields } from "../../packages/gateway-ai/src/contracts/combo-reasoning"

describe("combo reasoning policies", () => {
  test("tier selection stays independent of reasoning", () => {
    const payload={reasoning_effort:"low",service_tier:"flex"}
    for(const mode of ["provider-default","override"] as const){
      const member={modelId:"p/a",reasoning:{mode,effort:mode==="override"?"custom":undefined}}
      expect(applyComboMemberPolicy(payload,member,"priority").serviceTierOverride).toBe("priority")
      expect(applyComboMemberPolicy(payload,{...member,serviceTier:"inherit"},"priority").payload.service_tier).toBe("flex")
      expect(applyComboMemberPolicy(payload,{...member,serviceTier:"batch"},"priority").serviceTierOverride).toBe("batch")
    }
  })
  test("model default payload rejects transport and policy fields, including extra body", () => {
    expect(normalizeModelDefaultPayload({ temperature: 0.2, extra_body: { top_p: 0.9 } })).toEqual({ extra_body: { top_p: 0.9 }, temperature: 0.2 })
    for (const payload of [{ model: "other" }, { extra_body: { stream: true } }, { reasoning: {} }, { extra_body: { service_tier: "fast" } }, { extra_body: { google: { thinking_config: {} } } }, { generationConfig: { thinkingConfig: {} } }, JSON.parse('{"__proto__":{}}')]) {
      expect(() => normalizeModelDefaultPayload(payload)).toThrow()
    }
  })
  test("preserves current combo member policies", () => {
    expect(comboMembers({ members: ["p/a", "p/b"].map(modelId => ({ modelId, reasoning: { mode: "inherit" as const } })) })).toEqual([
      { modelId: "p/a", reasoning: { mode: "inherit" } },
      { modelId: "p/b", reasoning: { mode: "inherit" } },
    ])
  })

  test("removes client reasoning before applying a router override", () => {
    const payload = stripReasoningFields({
      reasoning: { effort: "low" },
      reasoning_effort: "medium",
      thinking: { type: "enabled" },
      output_config: { effort: "high", verbosity: "low" },
      extra_body: { reasoning_effort: "max", keep: true },
    })
    expect(payload).toEqual({ output_config: { verbosity: "low" }, extra_body: { keep: true } })
    expect(applyComboMemberPolicy({ reasoning_effort: "low" }, { modelId: "p/a", reasoning: { mode: "override", effort: "xhigh" } })).toEqual({ payload: {}, effort: "xhigh", reasoningPolicy: true })
  })

  test("keeps the original payload for inherit and defers to model policy for provider default", () => {
    expect(applyComboMemberPolicy({ reasoning_effort: "low" }, { modelId: "p/a", reasoning: { mode: "inherit" } }).payload).toEqual({ reasoning_effort: "low" })
    expect(applyComboMemberPolicy({ reasoning_effort: "low" }, { modelId: "p/a", reasoning: { mode: "inherit" } }).reasoningPolicy).toBeUndefined()
    expect(applyComboMemberPolicy({ reasoning_effort: "low" }, { modelId: "p/a", reasoning: { mode: "provider-default" } }).payload).toEqual({ reasoning_effort:"low" })
    expect(applyComboMemberPolicy({ reasoning_effort: "low" }, { modelId: "p/a", reasoning: { mode: "provider-default" } }).reasoningPolicy).toBeUndefined()
  })

  test("literal tier identifiers are distinct from policy modes", () => {
    for (const tier of ["inherit", "provider-default"]) {
      expect(applyComboMemberPolicy({}, { modelId: "p/a", serviceTier: `tier:${tier}` }, "flex").serviceTierOverride).toBe(tier)
    }
    expect(applyComboMemberPolicy({}, { modelId: "p/a", serviceTier: "inherit" }, "flex").serviceTierOverride).toBeUndefined()
    expect(applyComboMemberPolicy({}, { modelId: "p/a", serviceTier: "provider-default" }, "flex").serviceTierOverride).toBe("flex")
  })

  test("combo Fast override replaces client and custom tier fields", () => {
    expect(applyComboMemberPolicy({ service_tier: "flex", speed: "standard", extra_body: { service_tier: "flex" } }, {
      modelId: "p/a",
      serviceTier: "fast",
      customPayload: { service_tier: "ultrafast", speed: "standard", extra_body: { service_tier: "ultrafast" }, temperature: 0.2 },
    })).toEqual({
      payload: { temperature: 0.2 },
      serviceTierOverride: "fast",
      customPayload: { temperature: 0.2 },
    })
    expect(memberPolicyConfigHash({ modelId: "p/a", serviceTier: "fast" })).not.toBe(memberPolicyConfigHash({ modelId: "p/a" }))
  })

  test("deep merges custom payload without changing protected request fields", () => {
    expect(applyComboMemberPolicy({ model: "combo", messages: [{ role: "user", content: "hello" }], response_format: { type: "text" }, stop: ["old"] }, {
      modelId: "p/a",
      reasoning: { mode: "inherit" },
      customPayload: { response_format: { json_schema: { name: "answer" } }, stop: ["new"], temperature: 0.2 },
    }).payload).toEqual({
      model: "combo",
      messages: [{ role: "user", content: "hello" }],
      response_format: { type: "text", json_schema: { name: "answer" } },
      stop: ["new"],
      temperature: 0.2,
    })
    expect(() => normalizeComboCustomPayload({ model: "other" })).toThrow("Custom payload cannot override model.")
    expect(() => normalizeComboCustomPayload({ extra_body: { stream: true } })).toThrow("Custom payload cannot override extra_body.stream.")
    expect(() => normalizeComboCustomPayload([])).toThrow("Custom payload must be a JSON object.")
  })

  test("uses a stable policy hash for custom JSON key order", () => {
    const left = memberPolicyConfigHash({ modelId: "p/a", reasoning: { mode: "inherit" }, customPayload: { z: 1, nested: { b: 2, a: 1 } } })
    const right = memberPolicyConfigHash({ modelId: "p/a", reasoning: { mode: "inherit" }, customPayload: { nested: { a: 1, b: 2 }, z: 1 } })
    expect(left).toBe(right)
    expect(memberPolicyConfigHash({ modelId: "p/a", reasoning: { mode: "inherit" } })).toBe(JSON.stringify(["p/a", "inherit", "", {}]))
  })

  test("compiles overrides for each client protocol without changing the model", () => {
    const payload = { model: "workspace/provider/model", reasoning_effort: "low", output_config: { verbosity: "low" } }
    expect(applyReasoningOverride(payload, "high", "openai-chat")).toEqual({ model: "workspace/provider/model", reasoning_effort: "high", output_config: { verbosity: "low" } })
    expect(applyReasoningOverride(payload, "xhigh", "openai-responses")).toEqual({ model: "workspace/provider/model", reasoning: { effort: "xhigh" }, output_config: { verbosity: "low" } })
    expect(applyReasoningOverride(payload, "max", "anthropic-messages")).toEqual({ model: "workspace/provider/model", thinking: { type: "adaptive" }, output_config: { verbosity: "low", effort: "max" } })
    expect(applyReasoningOverride(payload, "auto", "anthropic-messages")).toEqual({ model: "workspace/provider/model", thinking: { type: "adaptive" }, output_config: { verbosity: "low" } })
    expect(applyReasoningOverride(payload, "none", "anthropic-messages")).toEqual({ model: "workspace/provider/model", thinking: { type: "disabled" }, output_config: { verbosity: "low" } })
    expect(applyReasoningOverride({ model: "m", reasoning: { effort: "low", summary: "auto" } }, "high", "openai-responses")).toEqual({ model: "m", reasoning: { summary: "auto", effort: "high" } })
  })
})
