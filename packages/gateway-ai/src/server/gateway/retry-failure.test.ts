import { expect, test } from "bun:test"
import { classifyUpstreamFailure, failureDimension, retryAfterMs } from "./retry-failure"

const bytes = (value: string) => new TextEncoder().encode(value)
const hint = (value: string) => new Headers({ "retry-after": value })

test("permanent quota and billing errors beat statuses except redirects", () => {
  expect(classifyUpstreamFailure(402, "")).toBe("quota")
  expect(classifyUpstreamFailure(400, '{"error":{"code":"plan_limit_reached"}}')).toBe("quota")
  expect(classifyUpstreamFailure(429, bytes('{"error":{"error":{"code":"free_quota_daily"}}}'))).toBe("quota")
  expect(classifyUpstreamFailure(429, '{"error":{"code":"billing_error"}}')).toBe("quota")
  expect(classifyUpstreamFailure(400, '{"response":{"error":{"code":"insufficient_quota"}}}')).toBe("quota")
  expect(classifyUpstreamFailure(500, "Insufficient quota")).toBe("quota")
  expect(classifyUpstreamFailure(400, '{"error":{"message":"Quota exhausted"}}')).toBe("quota")
  expect(classifyUpstreamFailure(307, '{"error":{"code":"insufficient_quota"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(302, '{"error":{"code":"plan_limit_reached"}}')).toBe("non-retryable")
})

test("credential failures exclude policy, model, and terminal errors", () => {
  expect(classifyUpstreamFailure(401, "{}")).toBe("credential")
  expect(classifyUpstreamFailure(403, "")).toBe("credential")
  expect(classifyUpstreamFailure(400, '{"error":{"code":"invalid_api_key"}}')).toBe("credential")
  expect(classifyUpstreamFailure(400, '{"error":{"detail":{"message":"Invalid gateway API key"}}}')).toBe("credential")
  expect(classifyUpstreamFailure(403, '{"error":{"code":"content_policy_violation"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(400, '{"error":{"code":"invalid_request_error","message":"Invalid payload"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(503, '{"error":{"type":"invalid_request_error"}}', hint("5"))).toBe("non-retryable")
  expect(classifyUpstreamFailure(503, '{"error":{"code":"provider_request_outcome_unknown"}}', hint("5"))).toBe("non-retryable")
})

test("explicit model errors are model scoped without matching unrelated payload wording", () => {
  expect(classifyUpstreamFailure(404, '{"error":{"code":"model_not_found"}}')).toBe("model")
  expect(classifyUpstreamFailure(403, '{"error":{"code":"model_not_found"}}')).toBe("model")
  expect(classifyUpstreamFailure(403, '{"error":{"code":"context_length_exceeded"}}')).toBe("model")
  expect(classifyUpstreamFailure(403, '{"error":{"code":"model_cooldown"}}')).toBe("model")
  expect(classifyUpstreamFailure(400, '{"error":{"message":"The model `demo` is not supported"}}')).toBe("model")
  expect(classifyUpstreamFailure(400, '{"error":{"message":"Unsupported model: demo"}}')).toBe("model")
  expect(classifyUpstreamFailure(404, '{"type":"error","error":{"type":"not_found_error","message":"model: demo"}}')).toBe("model")
  expect(classifyUpstreamFailure(503, '{"error":{"code":"model_not_supported"}}')).toBe("model")
  expect(classifyUpstreamFailure(400, '{"error":{"message":"Invalid payload for model X. Unsupported parameter"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(404, '{"error":{"message":"Not found"}}')).toBe("non-retryable")
})

test("synthetic routing cooldowns keep their scope even with a short retry hint", () => {
  expect(classifyUpstreamFailure(429, "All credentials for model demo are cooling down", hint("2"))).toBe("model")
  expect(classifyUpstreamFailure(429, "Codex cooldown is still active.", hint("2"))).toBe("cooldown")
  for (const code of ["codex_cooldown", "combo_cooldown", "combo_rate_limited"]) {
    expect(classifyUpstreamFailure(429, JSON.stringify({ error: { code } }), hint("2"))).toBe("cooldown")
  }
})

test("429 requires a confirmed limit or a valid Retry-After", () => {
  expect(classifyUpstreamFailure(429, "")).toBe("non-retryable")
  expect(classifyUpstreamFailure(429, "opaque upstream failure")).toBe("non-retryable")
  expect(classifyUpstreamFailure(429, '{"error":{"message":"something went wrong"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(429, '{"error":{"message":"temporary failure"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(429, "{}", hint("later"))).toBe("non-retryable")
  expect(classifyUpstreamFailure(429, '{"error":{"code":"rate_limit_exceeded"}}')).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"code":"rpm_limit_exceeded"}}')).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"code":"tpm_limit_exceeded"}}')).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"code":"tokens_per_minute_exceeded"}}')).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"type":"rate_limit_error"}}')).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"message":"Too many requests"}}')).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"message":"temporary failure"}}', hint("5"))).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, "", hint("0"))).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, "", hint("3"))).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, "", hint("Sun, 06 Nov 1994 08:49:37 GMT"))).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"code":"rate_limit_exceeded"}}', hint("bad"))).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"message":"too many concurrent requests"}}')).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"code":"concurrency_limit"}}')).toBe("rate-limit")
})

test("failure dimensions distinguish quota, billing, rate windows, and other failures", () => {
  const cases: [number, string, ReturnType<typeof failureDimension>][] = [
    [429, '{"error":{"code":"insufficient_quota"}}', "quota"],
    [500, '{"error":{"message":"Quota exhausted"}}', "quota"],
    [429, '{"error":{"code":"billing_error"}}', "billing"],
    [429, '{"error":{"code":"payment_required"}}', "billing"],
    [429, '{"error":{"code":"credit_balance_too_low"}}', "billing"],
    [401, "{}", "auth"],
    [403, "", "auth"],
    [400, '{"error":{"code":"invalid_api_key"}}', "auth"],
    [404, '{"error":{"code":"model_not_found"}}', "model"],
    [503, "{}", "overload"],
    [529, "", "overload"],
    [429, '{"error":{"code":"tokens_per_minute_exceeded"}}', "tokens"],
    [429, '{"error":{"code":"tpm_limit_exceeded"}}', "tokens"],
    [429, '{"error":{"code":"rpm_limit_exceeded"}}', "requests"],
    [429, '{"error":{"message":"Token limit exceeded"}}', "tokens"],
    [429, '{"error":{"message":"Too many concurrent requests"}}', "parallel"],
    [429, '{"error":{"code":"parallel_requests_exceeded"}}', "parallel"],
    [429, '{"error":{"code":"requests_per_minute_exceeded"}}', "requests"],
    [429, '{"error":{"message":"Rate limit reached"}}', "requests"],
    [429, "opaque upstream failure", "unknown"],
  ]
  for (const [status, body, dimension] of cases) expect(failureDimension(status, body)).toBe(dimension)
  expect(failureDimension(429, "", hint("5"))).toBe("requests")
})

test("only clear 503/529 overload signals are retryable", () => {
  expect(classifyUpstreamFailure(529, "")).toBe("retryable")
  expect(classifyUpstreamFailure(529, "not json")).toBe("retryable")
  expect(classifyUpstreamFailure(503, '{"error":"unavailable"}')).toBe("retryable")
  expect(classifyUpstreamFailure(503, '{"error":{"message":"unavailable"}}')).toBe("retryable")
  expect(classifyUpstreamFailure(503, '{"error":{"type":"overloaded_error"}}')).toBe("retryable")
  expect(classifyUpstreamFailure(503, '{"error":{"message":"The engine is overloaded; try again later."}}')).toBe("retryable")
  expect(classifyUpstreamFailure(503, '{"error":{"message":"The service is unavailable"}}')).toBe("retryable")
  expect(classifyUpstreamFailure(503, "", hint("0"))).toBe("retryable")
  expect(classifyUpstreamFailure(503, "{}", hint("5"))).toBe("retryable")

  expect(classifyUpstreamFailure(503, "{}")).toBe("non-retryable")
  expect(classifyUpstreamFailure(503, '{"error":{"message":"temporary failure"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(503, '{"error":{"message":"Provider credentials are unavailable."}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(503, "", hint("invalid"))).toBe("non-retryable")
  expect(classifyUpstreamFailure(503, "{broken json")).toBe("non-retryable")
  for (const status of [500, 502, 504]) {
    expect(classifyUpstreamFailure(status, "")).toBe("non-retryable")
    expect(classifyUpstreamFailure(status, '{"error":"unavailable"}')).toBe("non-retryable")
    expect(classifyUpstreamFailure(status, '{"error":{"message":"temporary failure"}}')).toBe("non-retryable")
    expect(classifyUpstreamFailure(status, '{"error":{"message":"try again"}}')).toBe("non-retryable")
  }
  expect(classifyUpstreamFailure(502, '{"error":{"code":"provider_request_outcome_unknown","message":"The provider request did not complete."}}')).toBe("non-retryable")
})

test("metadata, arbitrary fields, quoted input and oversized bodies are not inspected", () => {
  expect(classifyUpstreamFailure(500, '{"metadata":{"error":{"code":"plan_limit_reached"}}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(500, '{"input":"Insufficient quota"}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(500, '{"metadata":{"message":"Insufficient quota"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(503, '{"input":"unavailable"}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(503, '{"metadata":{"error":{"message":"unavailable"}}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(503, '"unavailable"')).toBe("non-retryable")
  expect(classifyUpstreamFailure(400, '"Insufficient quota"')).toBe("non-retryable")
  expect(classifyUpstreamFailure(400, '{"input":"Quota exhausted"')).toBe("non-retryable")
  expect(classifyUpstreamFailure(422, "x".repeat(9_000))).toBe("non-retryable")
  expect(classifyUpstreamFailure(503, `{"error":{"message":"unavailable","padding":"${"x".repeat(9_000)}"}}`)).toBe("non-retryable")
  expect(classifyUpstreamFailure(400, "{not json")).toBe("non-retryable")
  expect(classifyUpstreamFailure(307, "")).toBe("non-retryable")
  expect(classifyUpstreamFailure(0, "network outcome unknown")).toBe("non-retryable")
  expect(classifyUpstreamFailure(200, "")).toBe("non-retryable")
})

test("retryAfterMs accepts strict delay-seconds, including zero, and rejects malformed values", () => {
  expect(retryAfterMs(new Headers(), 1_000)).toBeUndefined()
  expect(retryAfterMs(hint("0"), 1_000)).toBe(0)
  expect(retryAfterMs(hint("000"), 1_000)).toBe(0)
  expect(retryAfterMs(hint("12"), 1_000)).toBe(12_000)
  expect(retryAfterMs(hint(" 12 "), 1_000)).toBe(12_000)
  for (const invalid of ["", " ", "-1", "+1", "1.5", "1e3", "12s", "1 2", "1,2", "NaN", "Infinity", "0x10"]) {
    expect(retryAfterMs(hint(invalid), 1_000)).toBeUndefined()
  }
})

test("retryAfterMs parses standard and obsolete HTTP dates without early retry", () => {
  const now = Date.UTC(1994, 10, 6, 8, 49, 37)
  for (const date of [
    "Sun, 06 Nov 1994 08:49:37 GMT",
    "Sunday, 06-Nov-94 08:49:37 GMT",
    "Sun Nov  6 08:49:37 1994",
  ]) {
    expect(retryAfterMs(hint(date), now)).toBe(0)
    expect(retryAfterMs(hint(date), now - 1_500)).toBe(1_500)
    expect(retryAfterMs(hint(date), now + 1_500)).toBe(0)
    expect(retryAfterMs(hint(date), now - 0.5)).toBe(1)
  }
  for (const invalid of [
    "Mon, 06 Nov 1994 08:49:37 GMT",
    "Sun, 30 Feb 2020 00:00:00 GMT",
    "Sun, 06 Nov 1994 24:00:00 GMT",
    "Sun, 06 Nov 1994 08:60:00 GMT",
    "Sun, 06 Nov 1994 08:49:60 GMT",
    "Sun, 06 Nov 1994 08:49:37 UTC",
    "Sun, 06 Nov 1994 08:49:37 GMT unexpected",
    "Sun, 06 Nov 1994 8:49:37 GMT",
    "1994-11-06T08:49:37Z",
  ]) {
    expect(retryAfterMs(hint(invalid), now)).toBeUndefined()
  }
})

test("generic invalid_request_error defers to explicit codes and otherwise stops message heuristics", () => {
  expect(classifyUpstreamFailure(400, '{"error":{"type":"invalid_request_error","code":"model_not_found"}}')).toBe("model")
  expect(classifyUpstreamFailure(400, '{"error":{"type":"invalid_request_error","code":"context_length_exceeded"}}')).toBe("model")
  expect(classifyUpstreamFailure(400, '{"error":{"type":"invalid_request_error","code":"invalid_api_key"}}')).toBe("credential")
  expect(classifyUpstreamFailure(400, '{"error":{"type":"invalid_request_error","code":"insufficient_quota"}}')).toBe("quota")
  expect(classifyUpstreamFailure(400, '{"error":{"type":"invalid_request_error","message":"Unsupported model: demo"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(400, '{"error":{"code":"invalid_request_error","message":"Insufficient quota"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(400, '{"error":{"type":"invalid_request_error","message":"Invalid API key"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(429, '{"error":{"type":"invalid_request_error","message":"Rate limit reached"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(400, '{"error":{"type":"invalid_request_error","code":"unsupported_parameter"}}')).toBe("non-retryable")
  expect(classifyUpstreamFailure(503, '{"error":{"type":"invalid_request_error","code":"unsupported_parameter"}}', hint("5"))).toBe("non-retryable")
  expect(classifyUpstreamFailure(503, '{"error":{"type":"invalid_request_error","code":"model_not_found","message":"invalid_request_error"}}', hint("5"))).toBe("model")
})

test("terminal request and timeout codes reject despite status hints", () => {
  for (const code of [
    "invalid_request", "invalid_payload", "validation_error", "unsupported_parameter",
    "request_timeout", "upstream_timeout", "gateway_timeout",
  ]) {
    expect(classifyUpstreamFailure(503, JSON.stringify({ error: { code } }), hint("5"))).toBe("non-retryable")
    expect(classifyUpstreamFailure(429, JSON.stringify({ error: { type: code } }), hint("5"))).toBe("non-retryable")
  }
})

test("timeout and ambiguous outcome text rejects despite hints and weaker signals", () => {
  for (const message of ["Gateway timeout", "The upstream request timed out", "The request timed out", "The request may have been processed."]) {
    for (const extra of [{}, { code: "upstream_unavailable" }, { type: "overloaded_error" }, { code: "invalid_model" }]) {
      const body = JSON.stringify({ error: { ...extra, message } })
      expect(classifyUpstreamFailure(503, body, hint("5"))).toBe("non-retryable")
      expect(classifyUpstreamFailure(429, body, hint("5"))).toBe("non-retryable")
    }
  }
})

test("permanent quota signals override hints and generic rate-limit signals", () => {
  for (const body of [
    { error: "plan_limit_reached" },
    { error: "free_quota_daily" },
    { error: { message: "plan_limit_reached" } },
    { error: { message: "free_quota_daily" } },
    { error: { message: "Weekly budget exceeded" } },
    { error: { code: "rate_limit_exceeded", message: "Weekly budget exceeded" } },
  ]) {
    expect(classifyUpstreamFailure(429, JSON.stringify(body), hint("5"))).toBe("quota")
    expect(classifyUpstreamFailure(503, JSON.stringify(body), hint("5"))).toBe("quota")
  }
  for (const message of [
    "You exceeded your current quota. Please check your plan and billing details.",
    "credit balance is too low",
    "insufficient quota",
  ]) {
    for (const error of [
      { code: "rate_limit_exceeded", message },
      { type: "rate_limit_error", message },
    ]) {
      expect(classifyUpstreamFailure(429, JSON.stringify({ error }), hint("5"))).toBe("quota")
    }
  }
})

test("explicit terminal codes reject even on 503 with a retry hint", () => {
  for (const body of [
    '{"error":{"code":"content_policy_violation"}}',
    '{"error":{"type":"provider_request_outcome_unknown"}}',
    '{"error":{"code":"gateway_timeout"}}',
  ]) {
    expect(classifyUpstreamFailure(503, body, hint("5"))).toBe("non-retryable")
  }
})

test("429 recognizes rate-limit wording while permanent quota messages stay quota", () => {
  expect(classifyUpstreamFailure(429, '{"error":{"message":"rate limited"}}')).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"message":"Rate limit reached for gpt-5"}}')).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"code":"rate_limited"}}')).toBe("rate-limit")
  for (const message of ["Quota exceeded", "Plan limit reached"]) {
    expect(classifyUpstreamFailure(400, JSON.stringify({ error: { message } }))).toBe("quota")
    expect(classifyUpstreamFailure(429, JSON.stringify({ error: { message } }))).toBe("quota")
    expect(classifyUpstreamFailure(429, JSON.stringify({ error: { message } }), hint("5"))).toBe("quota")
  }
  expect(classifyUpstreamFailure(429, '{"error":{"message":"Quota exceeded for requests per minute"}}')).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"code":"rate_limit_exceeded","message":"Quota exceeded"}}')).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, '{"error":{"code":"requests_per_minute_exceeded","message":"Plan limit reached"}}')).toBe("rate-limit")
})

test("503 explicit upstream_unavailable rejection is retryable with or without a hint", () => {
  expect(classifyUpstreamFailure(503, '{"error":{"code":"upstream_unavailable"}}')).toBe("retryable")
  expect(classifyUpstreamFailure(503, '{"error":{"code":"upstream_unavailable"}}', hint("5"))).toBe("retryable")
})

test("retryAfterMs bounds huge delays without overflowing or becoming immediately ready", () => {
  const huge = retryAfterMs(hint("9".repeat(400)), 1_000)
  expect(huge).toBe(Number.MAX_SAFE_INTEGER)
  expect(Number.isFinite(huge!)).toBe(true)
  expect(Number.isSafeInteger(huge!)).toBe(true)
  expect(retryAfterMs(hint("9007199254741"), 1_000)).toBe(Number.MAX_SAFE_INTEGER)
  expect(retryAfterMs(hint("9007199254740"), 1_000)).toBe(9_007_199_254_740_000)
  expect(retryAfterMs(hint("Sun, 06 Nov 1994 08:49:37 GMT"), Number.NaN)).toBeUndefined()
})

test("Kenari documented rate-limit and quota codes classify by dimension", () => {
  const kenari = (code: string) => JSON.stringify({ error: { code, message: "slow down" } })
  expect(classifyUpstreamFailure(429, kenari("free_quota_rpm"))).toBe("rate-limit")
  expect(failureDimension(429, kenari("free_quota_rpm"))).toBe("requests")
  expect(classifyUpstreamFailure(429, kenari("free_quota_concurrent"))).toBe("rate-limit")
  expect(failureDimension(429, kenari("free_quota_concurrent"))).toBe("parallel")
  expect(classifyUpstreamFailure(429, kenari("free_quota_daily"))).toBe("quota")
  expect(failureDimension(429, kenari("free_quota_daily"))).toBe("quota")
  expect(classifyUpstreamFailure(429, kenari("plan_limit_reached"))).toBe("quota")
  expect(classifyUpstreamFailure(429, kenari("pending_limit_reached"))).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, kenari("daily_limit_reached"))).toBe("rate-limit")
  expect(classifyUpstreamFailure(429, kenari("upstream_error"))).toBe("rate-limit")
  expect(failureDimension(429, kenari("upstream_error"))).toBe("overload")
  expect(classifyUpstreamFailure(503, kenari("upstream_error"))).toBe("retryable")
  expect(classifyUpstreamFailure(503, kenari("all_providers_failed"))).toBe("retryable")
  // Plain-text (non-JSON) 429 body used by one Kenari endpoint.
  expect(classifyUpstreamFailure(429, "too many requests, try again shortly")).toBe("rate-limit")
})

test("NaraRouter type envelope: RPM stays rate-limit, daily tier token quota is quota", () => {
  const rpm = '{"error":{"type":"rate_limited","message":"Rate limit exceeded. Please retry later.","request_id":"req_1"}}'
  expect(classifyUpstreamFailure(429, rpm)).toBe("rate-limit")
  expect(failureDimension(429, rpm)).toBe("requests")
  const daily = '{"error":{"type":"rate_limited","message":"This model tier daily token quota has been reached. Paid usage from your balance still works.","request_id":"req_2"}}'
  expect(classifyUpstreamFailure(429, daily)).toBe("quota")
  expect(failureDimension(429, daily)).toBe("quota")
  expect(classifyUpstreamFailure(503, '{"error":{"type":"service_unavailable","message":"The model service is temporarily unavailable."}}')).toBe("retryable")
})

test("LongCat documented 429 example and Fireworks TPM wording classify correctly", () => {
  const longcat = '{"error":{"code":"rate_limit_exceeded","message":"Request rate limit exceeded, please try again later","type":"rate_limit_error","retry_after":60}}'
  expect(classifyUpstreamFailure(429, longcat)).toBe("rate-limit")
  expect(failureDimension(429, longcat)).toBe("requests")
  const fireworks = '{"error":{"code":"rate_limit_exceeded","message":"TPM limit exceeded for model accounts/x/models/y"}}'
  expect(classifyUpstreamFailure(429, fireworks)).toBe("rate-limit")
  expect(failureDimension(429, fireworks)).toBe("tokens")
})
