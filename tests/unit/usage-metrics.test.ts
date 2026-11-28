import { describe, expect, test } from "bun:test"

import { calculateCostMicros, extractUsageMetrics, normalizeUsageMetrics } from "../../packages/gateway-ai/src/server/usage-metrics"

describe("usage metric extraction", () => {
  test("reads OpenAI Responses usage and cached input", () => {
    expect(extractUsageMetrics({
      response: {
        usage: {
          input_tokens: 139054,
          input_tokens_details: { cached_tokens: 137728 },
          output_tokens: 2719,
        },
      },
    })).toEqual({ input: 139054, output: 2719, cached: 137728 })
  })

  test("reads usage beside a Responses response envelope", () => {
    expect(extractUsageMetrics({
      type: "response.completed",
      response: { id: "resp_1" },
      usage: { input_tokens: 120, output_tokens: 8 },
    })).toEqual({ input: 120, output: 8 })
  })

  test("reads OpenAI-compatible and OpenRouter chat usage", () => {
    expect(extractUsageMetrics({
      usage: {
        prompt_tokens: 348533,
        prompt_tokens_details: { cached_tokens: 320000, cache_write_tokens: 1000 },
        completion_tokens: 1349,
      },
    })).toEqual({ input: 348533, output: 1349, cached: 320000, cacheCreation: 1000 })
  })

  test("combines Anthropic uncached, cache-read, and cache-created input", () => {
    expect(extractUsageMetrics({
      type: "message_start",
      message: {
        usage: {
          input_tokens: 120,
          cache_creation_input_tokens: 30,
          cache_read_input_tokens: 850,
          output_tokens: 4,
        },
      },
    })).toEqual({ input: 1000, output: 4, cached: 850, cacheCreation: 30 })
  })

  test("does not double count OpenAI Chat cached input inside prompt_tokens", () => {
    const payload = {
      usage: { prompt_tokens: 81715, completion_tokens: 509, total_tokens: 82224, cache_read_input_tokens: 80896 },
    }
    for (const profile of ["openai", "anthropic"] as const) {
      expect(extractUsageMetrics(payload, profile)).toEqual({ input: 81715, output: 509, cached: 80896 })
    }
  })

  test("keeps camel-case cache aliases and cache creation beside inclusive prompt_tokens", () => {
    const payload = {
      usage: { prompt_tokens: 81715, completion_tokens: 509, cacheReadInputTokens: 80896, cacheCreationInputTokens: 1024 },
    }
    for (const profile of ["openai", "anthropic"] as const) {
      expect(extractUsageMetrics(payload, profile)).toEqual({ input: 81715, output: 509, cached: 80896, cacheCreation: 1024 })
    }
  })

  test("keeps numeric input_tokens precedence over prompt_tokens even at zero", () => {
    const payload = {
      usage: { input_tokens: 0, prompt_tokens: 81715, output_tokens: 509, cache_read_input_tokens: 80896 },
    }
    for (const profile of ["openai", "anthropic"] as const) {
      expect(extractUsageMetrics(payload, profile)).toEqual({ input: 80896, output: 509, cached: 80896 })
    }
  })

  test("reads the captured TokenHarbor cache-hit usage without re-adding cache reads", () => {
    const cold = { prompt_tokens: 7450, completion_tokens: 1, total_tokens: 7451 }
    const cached = { prompt_tokens: 7450, completion_tokens: 1, total_tokens: 7451, prompt_tokens_details: {}, cache_creation_input_tokens: 0, cache_read_input_tokens: 7424 }
    for (const profile of ["openai", "anthropic"] as const) {
      expect(extractUsageMetrics({ choices: [], usage: cold }, profile)).toEqual({ input: 7450, output: 1 })
      expect(extractUsageMetrics({ choices: [], usage: cached }, profile)).toEqual({ input: 7450, output: 1, cached: 7424, cacheCreation: 0 })
    }
    const normalized = normalizeUsageMetrics(extractUsageMetrics({ choices: [], usage: cached }))
    expect(normalized.inputTokens - normalized.cacheReadTokens).toBe(26)
    expect(normalized).toMatchObject({ inputTokens: 7450, outputTokens: 1, cacheReadTokens: 7424, cacheUsageKnown: true, usageCompleteness: "complete" })
  })

  test("reads the observed flat chat usage without inventing cache fields", () => {
    const payload = { choices: [], usage: { prompt_tokens: 5, completion_tokens: 8, total_tokens: 13 } }
    for (const profile of ["openai", "anthropic"] as const) {
      expect(extractUsageMetrics(payload, profile)).toEqual({ input: 5, output: 8 })
    }
  })

  test("reads Gemini native usage metadata", () => {
    expect(extractUsageMetrics({
      usageMetadata: {
        promptTokenCount: 500,
        cachedContentTokenCount: 420,
        candidatesTokenCount: 80,
        totalTokenCount: 580,
      },
    })).toEqual({ input: 500, output: 80, cached: 420 })
  })

  test("reads DeepSeek cache hits and AWS Bedrock camel-case metrics", () => {
    expect(extractUsageMetrics({
      usage: { prompt_tokens: 900, completion_tokens: 100, prompt_cache_hit_tokens: 700 },
    })).toEqual({ input: 900, output: 100, cached: 700 })
    expect(extractUsageMetrics({
      "amazon-bedrock-invocationMetrics": {
        inputTokenCount: 600,
        outputTokenCount: 50,
        cacheReadInputTokenCount: 400,
      },
    })).toEqual({ input: 600, output: 50, cached: 400 })
  })

  test("keeps partial usage instead of inventing missing totals", () => {
    expect(extractUsageMetrics({ usage: { output_tokens: 42 } })).toEqual({ output: 42 })
    expect(extractUsageMetrics({ usage: { total_tokens: 42 } })).toBeUndefined()
  })

  test("does not call partial token usage exact", () => {
    const normalized = normalizeUsageMetrics({ input: 100 })
    expect(calculateCostMicros(normalized, {
      inputMicrosPerMillion: 1_000_000,
      outputMicrosPerMillion: 2_000_000,
      cacheReadMicrosPerMillion: 0,
      cacheCreationMicrosPerMillion: 0,
    })).toMatchObject({ costMicros: 100, pricingConfidence: "assumed" })
  })

  test("keeps complete token usage usable when cache-write metadata is omitted", () => {
    const normalized = normalizeUsageMetrics({ input: 27_340, cached: 26_368, output: 207 })
    expect(normalized).toMatchObject({ usageAvailable: true, usageCompleteness: "complete", cacheReadTokens: 26_368, cacheCreationTokens: 0 })
    expect(calculateCostMicros(normalized, {
      inputMicrosPerMillion: 10_000_000,
      outputMicrosPerMillion: 50_000_000,
      cacheReadMicrosPerMillion: 1_000_000,
      cacheCreationMicrosPerMillion: 12_500_000,
    })).toMatchObject({ costMicros: 46_438, pricingConfidence: "assumed" })
    expect((normalized as { cacheCreationProvided?: boolean }).cacheCreationProvided).toBe(false)
  })

  test("treats an explicit zero cache-write count as known", () => {
    const normalized = normalizeUsageMetrics({ input: 27_340, cached: 26_368, cacheCreation: 0, output: 207 })
    expect(calculateCostMicros(normalized, {
      inputMicrosPerMillion: 10_000_000,
      outputMicrosPerMillion: 50_000_000,
      cacheReadMicrosPerMillion: 1_000_000,
      cacheCreationMicrosPerMillion: 12_500_000,
    })).toMatchObject({ costMicros: 46_438, pricingConfidence: "exact" })
  })

  test("keeps missing cache-read metadata ambiguous", () => {
    const normalized = normalizeUsageMetrics({ input: 27_340, output: 207, cacheCreation: 0 })
    expect(calculateCostMicros(normalized, {
      inputMicrosPerMillion: 10_000_000,
      outputMicrosPerMillion: 50_000_000,
      cacheReadMicrosPerMillion: 1_000_000,
      cacheCreationMicrosPerMillion: 12_500_000,
    })).toMatchObject({ costMicros: 283_750, pricingConfidence: "assumed" })
    expect((normalized as { cacheReadProvided?: boolean }).cacheReadProvided).toBe(false)
  })

  test("settles inclusive chat input as uncached plus cached without crossing an exclusive-total context tier", () => {
    const usage = normalizeUsageMetrics(extractUsageMetrics({
      usage: { prompt_tokens: 81715, completion_tokens: 509, total_tokens: 82224, cache_read_input_tokens: 80896 },
    }))
    expect(usage).toMatchObject({ inputTokens: 81715, outputTokens: 509, cacheReadTokens: 80896, totalTokens: 82224 })
    expect(usage.inputTokens - usage.cacheReadTokens).toBe(819)
    const pricing = {
      inputMicrosPerMillion: 10_000_000,
      outputMicrosPerMillion: 50_000_000,
      cacheReadMicrosPerMillion: 1_000_000,
      cacheCreationMicrosPerMillion: 0,
      contextTiers: [{
        id: "exclusive-total",
        thresholdTokens: 100_000,
        inputMicrosPerMillion: 20_000_000,
        outputMicrosPerMillion: 100_000_000,
        cacheReadMicrosPerMillion: 2_000_000,
        cacheCreationMicrosPerMillion: 0,
      }],
    }
    const settled = calculateCostMicros(usage, pricing)
    expect(settled).toMatchObject({ costMicros: 114_536, pricingContextTier: "standard", pricingConfidence: "exact" })
    expect(settled.pricingContextTier).not.toBe("context-100000")
    expect(calculateCostMicros(normalizeUsageMetrics({ input: 162611, output: 509, cached: 80896 }), pricing))
      .toMatchObject({ pricingContextTier: "context-100000" })
  })

  test("sanitizes negative and overflowing provider counts", () => {
    const normalized = normalizeUsageMetrics({ input: -4, output: Number.MAX_VALUE })
    expect(normalized).toMatchObject({ inputTokens: 0, outputTokens: Number.MAX_SAFE_INTEGER, usageCompleteness: "partial" })
    expect(calculateCostMicros(normalized, {
      inputMicrosPerMillion: 1_000_000,
      outputMicrosPerMillion: 1_000_000,
      cacheReadMicrosPerMillion: 0,
      cacheCreationMicrosPerMillion: 0,
    }).costMicros).toBe(Number.MAX_SAFE_INTEGER)
  })
})
