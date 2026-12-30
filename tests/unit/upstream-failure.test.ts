import { expect, test } from "bun:test"
import { bodyRetryAfterMs, upstreamFailure, upstreamFailureDetails } from "../../packages/gateway-ai/src/server/upstream-failure"

test("extracts reset timing and safe code without logging sensitive message", async () => {
  const response = Response.json({ error: { type: "usage_limit_reached", message: "secret", resets_in_seconds: 600 } }, { status: 429 })
  expect(await upstreamFailure(response)).toEqual({ errorCode: "usage_limit_reached", retrySeconds: 600 })
  expect((await response.json()).error.message).toBe("secret")
})

test("opaque errors preserve fallback", async () => {
  expect(await upstreamFailure(new Response("invalid"))).toEqual({})
})

test("uses the earlier of the quota reset and explicit retry delay", () => {
  const now = 1_000_000
  expect(bodyRetryAfterMs({ error: { resets_in_seconds: 3_600, retry_after: "0.15" } }, now)).toBe(150)
  expect(bodyRetryAfterMs({ error: { resets_at: 4600 }, retry_after: 8 }, now)).toBe(8_000)
  expect(bodyRetryAfterMs({ error: { resets_at: 1000.125, retry_after: 8 } }, now)).toBe(125)
  expect(upstreamFailureDetails({ error: { resets_at: 1000.5, resets_in_seconds: 9, retry_after: 8 }, retry_after: 7 }, now)).toEqual({ retrySeconds: 1 })
  expect(upstreamFailureDetails({ error: { resets_at: "1000.2" } }, now)).toEqual({ retrySeconds: 1 })
  expect(upstreamFailureDetails({ error: { resets_at: 999, resets_in_seconds: "2.1", retry_after: 9 }, retry_after: 7 }, now)).toEqual({ retrySeconds: 3 })
  expect(upstreamFailureDetails({ error: { resets_in_seconds: 5 }, retry_after: 7 }, now)).toEqual({ retrySeconds: 5 })
  expect(upstreamFailureDetails({ error: { resets_in_seconds: true, retry_after: "1.2" }, retry_after: 7 }, now)).toEqual({ retrySeconds: 2 })
  expect(upstreamFailureDetails({ error: { retry_after: [2] }, retry_after: 7 }, now)).toEqual({ retrySeconds: 7 })
  expect(upstreamFailureDetails({ retry_after: "0x1" }, now)).toEqual({})
  expect(upstreamFailureDetails(undefined, now)).toEqual({})
})

test("accepts only strict positive finite numbers and decimal strings", () => {
  const invalid: unknown[] = [
    true, false, [2], { value: 2 }, "0x1", "1e3", "+1", "-1", " 1", "1 ", "1.", ".5", "1.2.3", "", "NaN", "Infinity",
    NaN, Infinity, -Infinity, -1, 0, "0", "0.0", Number.MAX_SAFE_INTEGER + 1, "9007199254740992", "9007199254740991.1", "9".repeat(400),
  ]
  for (const value of invalid) {
    expect(upstreamFailureDetails({ error: { retry_after: value } })).toEqual({})
    expect(upstreamFailureDetails({ retry_after: value })).toEqual({})
  }
  expect(upstreamFailureDetails({ error: { retry_after: 1.2 } })).toEqual({ retrySeconds: 2 })
  expect(upstreamFailureDetails({ error: { retry_after: "0.5" } })).toEqual({ retrySeconds: 1 })
  expect(upstreamFailureDetails({ error: { retry_after: "12.01" } })).toEqual({ retrySeconds: 13 })
})

test("never coerces objects with toString keys", () => {
  const throwing = { toString() { throw new Error("coerced") } }
  const payload = { toString: throwing, error: { code: "rate_limit_exceeded", retry_after: 2, toString: throwing } }
  expect(upstreamFailureDetails(payload, 0)).toEqual({ errorCode: "rate_limit_exceeded", retrySeconds: 2 })
  expect(upstreamFailureDetails({ error: { retry_after: throwing } }, 0)).toEqual({})
  expect(upstreamFailureDetails({ retry_after: { toString: "2" } }, 0)).toEqual({})
})

test("keeps only safe error codes", () => {
  expect(upstreamFailureDetails({ error: { code: "rate-limit:1", message: "secret" } })).toEqual({ errorCode: "rate-limit:1" })
  expect(upstreamFailureDetails({ error: { type: "sk-secret" } })).toEqual({})
  expect(upstreamFailureDetails({ error: { code: "bad code" } })).toEqual({})
  expect(upstreamFailureDetails({ error: { code: "a".repeat(81) } })).toEqual({})
  expect(upstreamFailureDetails({ error: { code: "usage_limit_reached" }, retry_after: true })).toEqual({ errorCode: "usage_limit_reached" })
})

test("response logging path rejects coerced retry hints", async () => {
  expect(await upstreamFailure(Response.json({ error: { type: "opaque", retry_after: true } }))).toEqual({ errorCode: "opaque" })
  expect(await upstreamFailure(Response.json({ error: { retry_after: [2] } }))).toEqual({})
  expect(await upstreamFailure(Response.json({ error: { retry_after: "0x1" } }))).toEqual({})
  expect(await upstreamFailure(Response.json({ toString: "x", error: { retry_after: 2 } }))).toEqual({ retrySeconds: 2 })
  expect(await upstreamFailure(new Response("x".repeat(8192)))).toEqual({})
})
