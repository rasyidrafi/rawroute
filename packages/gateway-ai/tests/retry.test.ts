import { expect, test } from "bun:test"
import { classifyUpstreamFailure, GatewayRetry } from "../src/server/gateway/retry"
import { RetryTraffic } from "../src/server/gateway/retry-traffic"

function clock(inputTokens = 0, random = 0, overrun = 0) {
  let now = 0
  const waits: number[] = []
  const retry = new GatewayRetry({
    inputTokens, now: () => now, random: () => random, traffic: new RetryTraffic(),
    wait: async ms => { waits.push(ms); now += ms + overrun },
  })
  return { retry, waits, advance: (ms: number) => { now += ms } }
}

const signal = () => new AbortController().signal

function rejectTarget(retry: GatewayRetry, key: string, hint?: string) {
  retry.dispatched(key)
  return retry.failed(key, 429, new Headers(hint === undefined ? {} : { "retry-after": hint }), "rate-limit")
}

test("classification remains available for response shaping", () => {
  expect(classifyUpstreamFailure(402, "")).toBe("quota")
  expect(classifyUpstreamFailure(400, "{}")).toBe("non-retryable")
  expect(classifyUpstreamFailure(422, "x".repeat(9_000))).toBe("non-retryable")
  expect(classifyUpstreamFailure(400, '{"error":{"code":"insufficient_quota"}}')).toBe("quota")
  for (const body of ["Insufficient quota", "Quota exhausted", "Credit balance too low", '{"error":"Insufficient quota"}']) {
    expect(classifyUpstreamFailure(400, body)).toBe("quota")
  }
  expect(classifyUpstreamFailure(307, "")).toBe("non-retryable")
})

test("an invalid credential reported as HTTP 400 only blocks the affected key", async () => {
  const { retry } = clock()
  const key = retry.key("owner", "provider", "model", "a")
  const alternative = retry.key("owner", "provider", "model", "b")
  retry.dispatched(key)
  const failure = classifyUpstreamFailure(400, '{"error":{"code":"invalid_api_key"}}')
  expect(retry.failed(key, 400, new Headers(), failure)).toBe(false)
  expect(retry.canDispatch(alternative)).toBe(true)
  expect(await retry.nextRound(signal())).toBe(false)
})

test("seconds and HTTP dates are respected on the very first failure", async () => {
  for (const [hint, expected] of [["3", 3_000], [new Date(4_000).toUTCString(), 4_000]] as const) {
    const { retry, waits } = clock()
    const target = retry.key("owner", "provider-a", "model", "credential")
    expect(rejectTarget(retry, target, hint)).toBe(true)
    expect(await retry.nextRound(signal())).toBe(true)
    expect(waits).toEqual([expected])
  }
})

test("zero, invalid, and past hints retain the 500ms backoff plus jitter", async () => {
  for (const hint of ["0", "invalid", new Date(0).toUTCString()]) {
    const { retry, waits, advance } = clock(0, 0.5)
    advance(1_000)
    const target = retry.key("owner", "provider-a", "model", "credential")
    expect(rejectTarget(retry, target, hint)).toBe(true)
    expect(await retry.nextRound(signal())).toBe(true)
    expect(waits).toEqual([550])
  }
})

test("a 12s hint is not shortened to fit the 5s wait budget", async () => {
  const { retry, waits, advance } = clock()
  const target = retry.key("owner", "provider-a", "model", "credential")
  expect(rejectTarget(retry, target, "12")).toBe(false)
  expect(await retry.nextRound(signal())).toBe(false)
  expect(waits).toEqual([])
  advance(10_000)
  expect(retry.canDispatch(target)).toBe(false)
  expect(await retry.nextRound(signal())).toBe(true)
  expect(waits).toEqual([2_000])
})

test("an excessive HTTP date uses the same 30s deadline for the caller and the probe", async () => {
  const { retry, waits } = clock(80_000)
  const key = retry.key("owner", "provider", "model", "credential")
  const headers = new Headers({ "retry-after": new Date(3_600_000).toUTCString() })
  retry.dispatched(key)
  expect(retry.failed(key, 503, headers)).toBe(true)
  expect(headers.get("retry-after")).toBe("30")
  expect(retry.preferredProbe([key])).toBe(key)
  expect(await retry.waitForProbe(key, signal())).toBe(true)
  expect(waits).toEqual([30_000])
  expect(retry.canDispatch(key)).toBe(true)
})

test("large prompts prefer a hinted target over an independent alternative only when affordable", () => {
  for (const [tokens, hint, probe, effective] of [
    [79_999, "2", false, "2"],
    [80_000, "2", true, "2"],
    [80_000, "6", true, "6"],
    [80_000, "10", true, "10"],
    [80_000, "40", true, "30"],
  ] as const) {
    const { retry } = clock(tokens)
    const a = retry.key("owner", "provider-a", "model", "credential-a")
    const b = retry.key("owner", "provider-b", "model", "credential-b")
    const headers = new Headers({ "retry-after": hint })
    retry.dispatched(a)
    expect(retry.failed(a, 429, headers, "rate-limit")).toBe(true)
    expect(headers.get("retry-after")).toBe(effective)
    expect(retry.preferredProbe([a, b])).toBe(probe ? a : undefined)
    expect(retry.canDispatch(b)).toBe(true)
  }
})

test("a 10s probe wait does not consume the ordinary 5s budget", async () => {
  const { retry, waits } = clock(80_000)
  const a = retry.key("owner", "provider-a", "model", "credential-a")
  const b = retry.key("owner", "provider-b", "model", "credential-b")
  expect(rejectTarget(retry, a, "10")).toBe(true)
  expect(retry.preferredProbe([a, b])).toBe(a)
  expect(await retry.waitForProbe(a, signal(), [a, b])).toBe(true)
  expect(waits).toEqual([10_000])
  expect(retry.round).toBe(1)
  expect(retry.canDispatch(a)).toBe(true)
  retry.block(a)
  retry.scheduleAdmission("rpm_limit", 5_000, [b])
  expect(await retry.nextRound(signal())).toBe(true)
  expect(waits).toEqual([10_000, 5_000])
})

test("probe waits use the post-defer effective hint cap", async () => {
  for (const hint of ["40", "3600"] as const) {
    const { retry, waits } = clock(80_000)
    const key = retry.key("owner", "provider", "model", "credential")
    expect(rejectTarget(retry, key, hint)).toBe(true)
    expect(await retry.waitForProbe(key, signal())).toBe(true)
    expect(waits).toEqual([30_000])
  }
})

test("probe pool overshoot rejects the probe wait", async () => {
  const { retry, waits } = clock(80_000, 0, 25_000)
  const key = retry.key("owner", "provider", "model", "credential")
  expect(rejectTarget(retry, key, "10")).toBe(true)
  expect(await retry.waitForProbe(key, signal())).toBe(false)
  expect(waits).toEqual([10_000])
  expect(retry.round).toBe(0)
  expect(retry.canDispatch(key)).toBe(false)
  expect(retry.preferredProbe([key])).toBeUndefined()
  expect(await retry.waitForProbe(key, signal())).toBe(false)
  expect(waits).toEqual([10_000])
})

test("a reserved fallback prevents probing the last same-provider credential", () => {
  const { retry } = clock(80_000)
  const endpoint = { endpoint: "https://a.example.test/v1" }
  const first = retry.key("owner", "provider-a", "model", "credential-a", endpoint)
  const second = retry.key("owner", "provider-a", "model", "credential-b", endpoint)
  const independent = retry.key("owner", "provider-b", "model", "credential-c")
  retry.reserveFallback = true
  retry.dispatched(first)
  expect(retry.failed(first, 429, new Headers({ "retry-after": "10" }), "rate-limit")).toBe(true)
  retry.dispatched(second)
  const headers = new Headers({ "retry-after": "10" })
  expect(retry.failed(second, 429, headers, "rate-limit")).toBe(false)
  expect(headers.get("retry-after")).toBe("10")
  expect(retry.preferredProbe([first, second, independent])).toBeUndefined()
  expect(retry.canDispatch(independent)).toBe(true)
})

test("a failed probe retry stops probing and leaves fallback available", async () => {
  const { retry, waits } = clock(80_000)
  const a = retry.key("owner", "provider-a", "model", "credential-a")
  const b = retry.key("owner", "provider-b", "model", "credential-b")
  expect(rejectTarget(retry, a, "10")).toBe(true)
  expect(await retry.waitForProbe(a, signal(), [a, b])).toBe(true)
  retry.dispatched(a)
  const headers = new Headers({ "retry-after": "10" })
  expect(retry.failed(a, 429, headers, "rate-limit")).toBe(false)
  expect(retry.preferredProbe([a, b])).toBeUndefined()
  expect(retry.canDispatch(b)).toBe(true)
  expect(waits).toEqual([10_000])
})

test("backoff doubles across different targets", async () => {
  const { retry, waits } = clock()
  const a = retry.key("owner", "provider-a", "model", "credential-a")
  const b = retry.key("owner", "provider-b", "model", "credential-b")
  expect(rejectTarget(retry, a)).toBe(true)
  expect(await retry.nextRound(signal())).toBe(true)
  retry.block(a)
  expect(rejectTarget(retry, b)).toBe(true)
  expect(await retry.nextRound(signal())).toBe(true)
  expect(waits).toEqual([500, 1_000])
})

test("stops after two dispatches to the same target without a final sleep", async () => {
  const { retry, waits } = clock()
  const key = retry.key("owner", "provider", "model", "credential")
  expect(rejectTarget(retry, key)).toBe(true)
  expect(await retry.nextRound(signal())).toBe(true)
  expect(rejectTarget(retry, key)).toBe(false)
  expect(retry.count).toBe(2)
  expect(retry.canDispatch(key)).toBe(false)
  expect(await retry.nextRound(signal())).toBe(false)
  expect(waits).toEqual([500])
})

test("rotates across providers and stops after three dispatches without a final sleep", async () => {
  const { retry, waits } = clock()
  const a = retry.key("owner", "provider-a", "model", "credential-a")
  const b = retry.key("owner", "provider-b", "model", "credential-b")
  const keys = [a, b]
  const next = () => retry.orderedTargets(keys).find(key => retry.canDispatch(key))
  expect(next()).toBe(a)
  expect(rejectTarget(retry, a)).toBe(true)
  expect(retry.orderedTargets(keys)).toEqual([b, a])
  expect(next()).toBe(b)
  expect(rejectTarget(retry, b)).toBe(true)
  expect(retry.orderedTargets(keys)).toEqual([a, b])
  expect(next()).toBeUndefined()
  expect(await retry.nextRound(signal())).toBe(true)
  expect(next()).toBe(a)
  expect(rejectTarget(retry, a)).toBe(false)
  expect(retry.count).toBe(3)
  expect(retry.stopReason()).toBe("dispatch_limit")
  expect(await retry.nextRound(signal())).toBe(false)
  expect(waits).toEqual([500])
})

test("hard quota blocks the entire account while an independent account stays available", () => {
  const { retry, advance } = clock()
  const target = retry.key("owner", "provider", "model-a", "credential-a", { accountId: "account-a" })
  const sameAccount = retry.key("owner", "provider", "model-b", "credential-b", { accountId: "account-a" })
  const independent = retry.key("owner", "provider", "model-c", "credential-c", { accountId: "account-b" })
  retry.dispatched(target)
  expect(retry.failed(target, 402, new Headers({ "retry-after": "5" }), "quota")).toBe(false)
  advance(10_000)
  expect(retry.canDispatch(target)).toBe(false)
  expect(retry.canDispatch(sameAccount)).toBe(false)
  expect(retry.canDispatch(independent)).toBe(true)
})

test("abort cancels a scheduled wait", async () => {
  const retry = new GatewayRetry({
    traffic: new RetryTraffic(), now: () => 0,
    wait: (_ms, s) => new Promise<void>((_, reject) => s.addEventListener("abort", () => reject(s.reason), { once: true })),
  })
  expect(rejectTarget(retry, retry.key("owner", "provider", "model", "credential"))).toBe(true)
  const controller = new AbortController()
  const waiting = retry.nextRound(controller.signal)
  controller.abort(new Error("cancel retry"))
  await expect(waiting).rejects.toThrow("cancel retry")
})

test("local RPM admission wakes once without a dispatch", async () => {
  const { retry, waits } = clock()
  const key = retry.key("owner", "provider", "model", "credential")
  retry.scheduleAdmission("rpm_limit", 1_000, [key])
  expect(await retry.nextRound(signal())).toBe(true)
  retry.scheduleAdmission("rpm_limit", 1_000, [key])
  expect(await retry.nextRound(signal())).toBe(false)
  expect(waits).toEqual([1_000])
  expect(retry.count).toBe(0)
})

test("local concurrency admission polls three bounded times without dispatch", async () => {
  const { retry, waits } = clock()
  const key = retry.key("owner", "provider", "model", "credential")
  for (let i = 0; i < 3; i++) {
    retry.scheduleAdmission("concurrency_limit", undefined, [key])
    expect(await retry.nextRound(signal())).toBe(true)
  }
  retry.scheduleAdmission("concurrency_limit", undefined, [key])
  expect(await retry.nextRound(signal())).toBe(false)
  expect(waits).toEqual([250, 500, 1_000])
  expect(retry.count).toBe(0)
})

test("local and upstream waits share the 5s budget through the exact boundary", async () => {
  const { retry, waits } = clock()
  const key = retry.key("owner", "provider", "model", "credential")
  retry.scheduleAdmission("rpm_limit", 2_000, [key])
  expect(await retry.nextRound(signal())).toBe(true)
  expect(rejectTarget(retry, key, "3")).toBe(true)
  expect(await retry.nextRound(signal())).toBe(true)
  expect(waits).toEqual([2_000, 3_000])
  expect(retry.canDispatch(key)).toBe(true)
  retry.scheduleAdmission("concurrency_limit", undefined, [key])
  expect(await retry.nextRound(signal())).toBe(false)
})

test("overslept local and upstream waits charge actual elapsed time", async () => {
  const { retry, waits } = clock(0, 0, 750)
  const key = retry.key("owner", "provider", "model", "credential")
  retry.scheduleAdmission("rpm_limit", 1_000, [key])
  expect(await retry.nextRound(signal())).toBe(true)
  expect(rejectTarget(retry, key, "3")).toBe(true)
  expect(await retry.nextRound(signal())).toBe(false)
  expect(waits).toEqual([1_000, 3_000])
  expect(retry.stopReason()).toBe("deadline")
})

test("300s retry-start deadline blocks retry after slow provider or crossing wait", async () => {
  const slow = clock()
  const slowKey = slow.retry.key("owner", "provider", "model", "credential")
  slow.retry.dispatched(slowKey)
  slow.advance(300_000)
  expect(slow.retry.failed(slowKey, 429, new Headers(), "rate-limit")).toBe(false)
  expect(slow.retry.canDispatch(slowKey)).toBe(false)
  expect(slow.retry.stopReason()).toBe("deadline")

  const crossing = clock()
  const crossKey = crossing.retry.key("owner", "provider", "model", "credential")
  crossing.advance(299_000)
  crossing.retry.scheduleAdmission("rpm_limit", 2_000, [crossKey])
  expect(await crossing.retry.nextRound(signal())).toBe(false)
  expect(crossing.waits).toEqual([])
  expect(crossing.retry.stopReason()).toBe("deadline")
})

test("51s of provider time still allows a retry", async () => {
  const { retry, waits, advance } = clock()
  const key = retry.key("owner", "provider", "model", "credential")
  retry.dispatched(key)
  advance(51_000)
  expect(retry.failed(key, 429, new Headers(), "rate-limit")).toBe(true)
  expect(await retry.nextRound(signal())).toBe(true)
  expect(waits).toEqual([500])
  expect(retry.canDispatch(key)).toBe(true)
})
