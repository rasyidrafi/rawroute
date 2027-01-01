import { expect, test } from "bun:test"
import { bodyRetryAfterMs, bodyTiming, upstreamFailure, upstreamFailureDetails } from "../../packages/gateway-ai/src/server/upstream-failure"

test("extracts reset timing and safe code without logging sensitive message", async () => {
  const response = Response.json({ error: { type: "usage_limit_reached", message: "secret", resets_in_seconds: 600 } }, { status: 429 })
  expect(await upstreamFailure(response)).toEqual({ errorCode: "usage_limit_reached", retrySeconds: 600 })
  expect((await response.json()).error.message).toBe("secret")
})

test("opaque errors preserve fallback", async () => {
  expect(await upstreamFailure(new Response("invalid"))).toEqual({})
})

test("uses the earlier of the quota reset and explicit retry delay", () => {
  const now = 1_700_000_000_000
  const nowSeconds = now / 1_000
  expect(bodyRetryAfterMs({ error: { resets_in_seconds: 3_600, retry_after: "0.15" } }, now)).toBe(150)
  expect(bodyRetryAfterMs({ error: { resets_at: nowSeconds + 4_600 }, retry_after: 8 }, now)).toBe(8_000)
  expect(bodyRetryAfterMs({ error: { resets_at: nowSeconds + 0.125, retry_after: 8 } }, now)).toBe(125)
  expect(upstreamFailureDetails({ error: { resets_at: nowSeconds + 0.5, resets_in_seconds: 9, retry_after: 8 }, retry_after: 7 }, now)).toEqual({ retrySeconds: 1 })
  expect(upstreamFailureDetails({ error: { resets_at: String(nowSeconds + 0.2) } }, now)).toEqual({ retrySeconds: 1 })
  expect(upstreamFailureDetails({ error: { resets_at: nowSeconds - 1, resets_in_seconds: "2.1", retry_after: 9 }, retry_after: 7 }, now)).toEqual({ retrySeconds: 3 })
  expect(upstreamFailureDetails({ error: { resets_in_seconds: 5 }, retry_after: 7 }, now)).toEqual({ retrySeconds: 5 })
  expect(upstreamFailureDetails({ error: { resets_in_seconds: true, retry_after: "1.2" }, retry_after: 7 }, now)).toEqual({ retrySeconds: 2 })
  expect(upstreamFailureDetails({ error: { retry_after: [2] }, retry_after: 7 }, now)).toEqual({ retrySeconds: 7 })
  expect(upstreamFailureDetails({ retry_after: "0x1" }, now)).toEqual({})
  expect(upstreamFailureDetails(undefined, now)).toEqual({})
})

test("accepts only strict bounded finite numbers and decimal strings", () => {
  const invalid: unknown[] = [
    true, false, [2], { value: 2 }, "0x1", "1e3", "+1", "-1", " 1", "1 ", "1.", ".5", "1.2.3", "", "NaN", "Infinity",
    NaN, Infinity, -Infinity, -1, Number.MAX_SAFE_INTEGER + 1, "9007199254740992", "9007199254740991.1", "9".repeat(400),
  ]
  for (const value of invalid) {
    expect(upstreamFailureDetails({ error: { retry_after: value } })).toEqual({})
    expect(upstreamFailureDetails({ retry_after: value })).toEqual({})
  }
  expect(upstreamFailureDetails({ error: { retry_after: 1.2 } })).toEqual({ retrySeconds: 2 })
  expect(upstreamFailureDetails({ error: { retry_after: "0.5" } })).toEqual({ retrySeconds: 1 })
  expect(upstreamFailureDetails({ error: { retry_after: "12.01" } })).toEqual({ retrySeconds: 13 })
  expect(upstreamFailureDetails({ error: { retry_after: 0 } })).toEqual({ retrySeconds: 0 })
})

test("bodyTiming reads the documented instruction and reset fields", () => {
  const now = 1_700_000_000_000
  const nowSeconds = now / 1_000
  const instructions: [Record<string, unknown>, number][] = [
    [{ error: { retry_after: 1.25 } }, 1_250],
    [{ retry_after: "0.5" }, 500],
    [{ error: { retryAfter: 2 } }, 2_000],
    [{ retryAfter: "90s" }, 90_000],
    [{ retry_in_seconds: "1m20s" }, 80_000],
    [{ error: { retry_after_ms: 1.2 } }, 2],
    [{ retry_after_ms: "500ms" }, 500],
  ]
  for (const [payload, delayMs] of instructions) expect(bodyTiming(payload, now)).toEqual({ delayMs, kind: "instruction" })

  const resets: [Record<string, unknown>, number][] = [
    [{ error: { resets_at: nowSeconds + 10 } }, 10_000],
    [{ error: { reset_at: now + 10_000 } }, 10_000],
    [{ resetAt: String(nowSeconds + 10) }, 10_000],
    [{ error: { resets_in_seconds: 2.1 } }, 2_100],
    [{ reset_after_seconds: "2m" }, 120_000],
  ]
  for (const [payload, delayMs] of resets) expect(bodyTiming(payload, now)).toEqual({ delayMs, kind: "reset" })

  const retryAtInstructions: [Record<string, unknown>, number][] = [
    [{ error: { retry_at: "2023-11-14T22:13:30Z" } }, 10_000],
    [{ retryAt: "2023-11-14T17:13:30-05:00" }, 10_000],
  ]
  for (const [payload, delayMs] of retryAtInstructions) {
    expect(bodyTiming(payload, now)).toEqual({ delayMs, kind: "instruction" })
    expect(bodyRetryAfterMs(payload, now)).toBe(delayMs)
  }
})

test("bodyTiming validates epoch dates, RetryInfo, and duration strings", () => {
  const now = 1_700_000_000_000
  expect(bodyTiming({ error: { reset_at: "2023-11-14T22:13:30" } }, now)).toBeUndefined()
  expect(bodyTiming({ error: { reset_at: "2023-02-30T22:13:30Z" } }, now)).toBeUndefined()
  expect(bodyTiming({ error: { reset_at: "2023-11-14T22:13:30+24:00" } }, now)).toBeUndefined()
  expect(bodyTiming({ error: { reset_at: "0x6553f10e" } }, now)).toBeUndefined()

  expect(bodyTiming({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1.250s" }] } }, now))
    .toEqual({ delayMs: 1_250, kind: "instruction" })
  expect(bodyTiming({ error: { detail: { "@type": "google.rpc.RetryInfo", retryDelay: { seconds: 1, nanos: 250_000_000 } } } }, now))
    .toEqual({ delayMs: 1_250, kind: "instruction" })
  expect(bodyTiming({ error: { details: [{ "@type": "google.rpc.RetryInfo", retryDelay: "500ms" }] } }, now))
    .toEqual({ delayMs: 500, kind: "instruction" })
  expect(bodyTiming({ error: { retry_after: "500ms" } }, now)).toEqual({ delayMs: 500, kind: "instruction" })
  expect(bodyTiming({ error: { retry_in_seconds: "1m20s" } }, now)).toEqual({ delayMs: 80_000, kind: "instruction" })
  expect(bodyTiming({ error: { reset_after_seconds: "2m" } }, now)).toEqual({ delayMs: 120_000, kind: "reset" })
})

test("bodyTiming skips invalid candidates and rejects values beyond 366 days", () => {
  const invalid: unknown[] = [
    true, false, {}, [2], "0x10", "1e3", "-1", -1, NaN, Infinity, -Infinity,
    String(366 * 24 * 60 * 60 + 1), `${366 * 24 * 60 * 60 + 1}s`, `${366 * 24 * 60 * 60 * 1_000 + 1}ms`,
  ]
  for (const value of invalid) expect(bodyTiming({ error: { retry_after: value } }, 1_700_000_000_000)).toBeUndefined()

  expect(bodyTiming({ error: { retry_after: true, retryAfter: 3 } }, 1_700_000_000_000))
    .toEqual({ delayMs: 3_000, kind: "instruction" })
  expect(bodyTiming({ error: { retry_after: "bad", resets_at: 999 } }, 1_700_000_000_000)).toBeUndefined()
  expect(bodyTiming({ error: { reset_at: 1_700_000_000 + 366 * 24 * 60 * 60 + 1 } }, 1_700_000_000_000)).toBeUndefined()
  expect(bodyTiming({ error: { retry_after: 5, resets_in_seconds: 2 } }, 1_700_000_000_000))
    .toEqual({ delayMs: 5_000, kind: "instruction" })
  expect(bodyRetryAfterMs({ error: { retry_after: 5, resets_in_seconds: 2 } }, 1_700_000_000_000)).toBe(2_000)
  expect(bodyTiming({ error: { retry_after: 40 * 24 * 60 * 60 } }, 1_700_000_000_000))
    .toEqual({ delayMs: 40 * 24 * 60 * 60_000, kind: "instruction" })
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

test("LongCat documented retry_after body field is an instruction", () => {
  const payload = { error: { code: "rate_limit_exceeded", message: "Request rate limit exceeded, please try again later", type: "rate_limit_error", retry_after: 60 } }
  expect(bodyTiming(payload, 0)).toEqual({ delayMs: 60_000, kind: "instruction" })
  expect(bodyRetryAfterMs(payload, 0)).toBe(60_000)
})
