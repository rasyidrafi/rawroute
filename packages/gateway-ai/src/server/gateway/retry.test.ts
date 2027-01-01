import { expect, test } from "bun:test"
import { GatewayRetry } from "./retry"
import { RetryTraffic } from "./retry-traffic"

const createRetry = () => new GatewayRetry({ traffic: new RetryTraffic() })

test("model kind blocks sibling credentials but allows a distinct model", () => {
  const retry = createRetry()
  const first = retry.key("owner", "provider", "model", "first")
  const sibling = retry.key("owner", "provider", "model", "next")
  const otherModel = retry.key("owner", "provider", "other", "next")
  retry.dispatched(first)
  retry.failed(first, 400, new Headers(), "model")
  expect(retry.canDispatch(sibling)).toBe(false)
  expect(retry.canDispatch(otherModel)).toBe(true)
})

test("non-retryable invalid payload is terminal across owners and providers", () => {
  const retry = createRetry()
  const first = retry.key("owner", "provider", "model", "first")
  const other = retry.key("other", "other-provider", "other-model", "other-key")
  retry.dispatched(first)
  retry.failed(first, 400, new Headers(), "non-retryable")
  expect(retry.terminal).toBe(true)
  expect(retry.canDispatch(other)).toBe(false)
})

test("opaque non-retryable failures do not create shared backoff entries", () => {
  const traffic = new RetryTraffic()
  const retry = new GatewayRetry({ traffic })
  const key = retry.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  retry.dispatched(key)
  expect(retry.failed(key, 429, new Headers(), "non-retryable")).toBe(false)
  expect(traffic.cooldown({ owner: "owner", provider: "provider", model: "model", credential: "credential", accountId: "account", endpoint: "https://api.example.test/v1" }, 0)).toBeUndefined()
})

test("credential kind blocks aliases sharing a key but allows independent keys", () => {
  const retry = createRetry()
  const first = retry.key("owner", "provider", "model-a", "shared-key")
  const alias = retry.key("owner", "provider", "model-b", "shared-key")
  const independent = retry.key("owner", "provider", "model-a", "independent-key")
  retry.dispatched(first)
  retry.failed(first, 401, new Headers(), "credential")
  expect(retry.canDispatch(alias)).toBe(false)
  expect(retry.canDispatch(independent)).toBe(true)
})

test("x-should-retry false vetoes all fallback even when transient", () => {
  const retry = createRetry()
  const first = retry.key("owner", "provider", "model", "first")
  const fallback = retry.key("other", "other-provider", "model", "other-key")
  retry.dispatched(first)
  retry.failed(first, 503, new Headers({ "x-should-retry": "false", "retry-after": "1" }))
  expect(retry.terminal).toBe(true)
  expect(retry.canDispatch(fallback)).toBe(false)
})

test("large prompt hint remains a real hold while an independent target is immediately ready", () => {
  const now = 10_000
  const traffic = new RetryTraffic()
  const retry = new GatewayRetry({ inputTokens: 80_000, traffic, now: () => now, random: () => 0 })
  const first = retry.key("owner", "provider", "model", "credential-a", { accountId: "account-a", endpoint: "https://api.example.test/v1" })
  const independent = retry.key("owner", "provider", "model", "credential-b", { accountId: "account-b", endpoint: "https://api.example.test/v1" })
  retry.dispatched(first)
  const headers = new Headers({ "retry-after": "3600" })

  expect(retry.failed(first, 429, headers, "rate-limit")).toBe(false)
  expect(headers.get("retry-after")).toBe("3600")
  expect(traffic.cooldown({ owner: "owner", provider: "provider", model: "model", credential: "credential-a", accountId: "account-a", endpoint: "https://api.example.test/v1" }, now))
    .toEqual({ until: now + 3_600_000, status: 429 })
  expect(retry.canDispatch(independent)).toBe(true)
})

test("probe claims are single-flight, enumeration is pure, and terminal outcomes release them", () => {
  let now = 0
  const traffic = new RetryTraffic()
  const target = { owner: "owner", provider: "provider", model: "model", credential: "credential", accountId: "account", endpoint: "https://api.example.test/v1" }
  traffic.defer(target, "rate-limit", 429, 1_000, 0)
  const first = new GatewayRetry({ traffic, now: () => now })
  const firstKey = first.key(target.owner, target.provider, target.model, target.credential, target)
  const second = new GatewayRetry({ traffic, now: () => now })
  const secondKey = second.key(target.owner, target.provider, target.model, target.credential, target)

  expect(first.needsProbe(firstKey)).toBe(false)
  expect(first.claimProbe(firstKey)).toBe(true)
  now = 1_000
  expect(first.needsProbe(firstKey)).toBe(true)
  expect(first.canDispatch(firstKey)).toBe(true)
  expect(traffic.probeHeld(target, "rate-limit", now)).toBe(false)
  expect(first.claimProbe(firstKey)).toBe(true)
  expect(second.claimProbe(secondKey)).toBe(false)
  expect(second.canDispatch(secondKey)).toBe(false)
  first.dispatched(firstKey)
  first.succeeded()
  expect(traffic.probeHeld(target, "rate-limit", now)).toBe(true)
  first.releaseProbeClaim(firstKey)
  first.releaseProbeClaim(firstKey)
  expect(traffic.probeHeld(target, "rate-limit", now)).toBe(false)

  traffic.defer(target, "rate-limit", 429, 2_000, now)
  now = 2_000
  const third = new GatewayRetry({ traffic, now: () => now })
  const thirdKey = third.key(target.owner, target.provider, target.model, target.credential, target)
  expect(third.claimProbe(thirdKey)).toBe(true)
  third.dispatched(thirdKey)
  third.failed(thirdKey, 429, new Headers(), "rate-limit")
  expect(traffic.probeHeld(target, "rate-limit", now)).toBe(false)
})

test("no-hint failure uses a shared class cooldown and schedules a quicker same-request retry", async () => {
  const traffic = new RetryTraffic()
  let now = 0
  const waits: number[] = []
  const retry = new GatewayRetry({ traffic, now: () => now, random: () => 0, wait: async ms => { waits.push(ms); now += ms } })
  const key = retry.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  retry.dispatched(key)
  expect(retry.failed(key, 429, new Headers(), "rate-limit", "requests")).toBe(true)
  expect(traffic.cooldown({ owner: "owner", provider: "provider", model: "model", credential: "credential", accountId: "account", endpoint: "https://api.example.test/v1" }, now))
    .toEqual({ until: 1_000, status: null })
  expect(await retry.nextRound(new AbortController().signal)).toBe(true)
  expect(now).toBe(500)
  expect(waits).toEqual([500])
  expect(retry.canDispatch(key)).toBe(true)
})

test("no-hint cooldowns become synthetic routing unavailable without retry-after", () => {
  const traffic = new RetryTraffic()
  const retry = new GatewayRetry({ traffic, now: () => 0 })
  const key = retry.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  retry.dispatched(key)
  retry.failed(key, 429, new Headers(), "rate-limit", "requests")
  expect(traffic.cooldown({ owner: "owner", provider: "provider", model: "model", credential: "credential", accountId: "account", endpoint: "https://api.example.test/v1" }, 0))
    .toEqual({ until: 1_000, status: null })

  const nextRequest = new GatewayRetry({ traffic, now: () => 0 })
  const nextKey = nextRequest.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  expect(nextRequest.canDispatch(nextKey)).toBe(false)
  const synthetic = nextRequest.cooldownFailure()!
  expect(synthetic.status).toBe(503)
  expect(synthetic.headers.get("retry-after")).toBeNull()
})

test("an ignored no-hint gate cannot mask a shorter overlapping mandatory gate", async () => {
  let now = 100
  const waits: number[] = []
  const traffic = new RetryTraffic()
  const retry = new GatewayRetry({ traffic, now: () => now, random: () => 0, wait: async ms => { waits.push(ms); now += ms } })
  const key = retry.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  const target = { owner: "owner", provider: "provider", model: "model", credential: "credential", accountId: "account", endpoint: "https://api.example.test/v1" }

  retry.dispatched(key)
  expect(retry.failed(key, 429, new Headers(), "rate-limit", "requests")).toBe(true)
  expect(traffic.cooldown(target, now)).toEqual({ until: 1_100, status: null })
  traffic.defer(target, "retryable", 503, 1_050, now)

  now = 600
  expect(await retry.nextRound(new AbortController().signal)).toBe(true)
  expect(waits).toEqual([450])
  expect(now).toBe(1_050)
  expect(retry.canDispatch(key)).toBe(true)
})

test("forecast failure keeps the provider hint on its response and an internal probe gate", () => {
  const traffic = new RetryTraffic()
  const retry = new GatewayRetry({ traffic, now: () => 0 })
  const target = retry.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  retry.dispatched(target)
  const headers = new Headers({ "retry-after": "3600" })
  retry.failed(target, 429, headers, "rate-limit", "requests", { forecast: true })

  expect(headers.get("retry-after")).toBe("3600")
  expect(traffic.cooldown({ owner: "owner", provider: "provider", model: "model", credential: "credential", accountId: "account", endpoint: "https://api.example.test/v1" }, 0))
    .toEqual({ until: 30_000, status: null })
})

test("a mandatory instruction stays public when it extends an advisory gate", () => {
  const now = 0
  const traffic = new RetryTraffic()
  const first = new GatewayRetry({ traffic, now: () => now, random: () => 0 })
  const target = first.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  first.dispatched(target)
  first.failed(target, 429, new Headers({ "retry-after": "3600" }), "rate-limit", "requests", { forecast: true })

  const second = new GatewayRetry({ traffic, now: () => now, random: () => 0 })
  const secondTarget = second.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  second.dispatched(secondTarget)
  const headers = new Headers({ "retry-after": "5" })
  second.failed(secondTarget, 429, headers, "rate-limit", "requests")

  expect(headers.get("retry-after")).toBe("5")
  expect(traffic.cooldown({ owner: "owner", provider: "provider", model: "model", credential: "credential", accountId: "account", endpoint: "https://api.example.test/v1" }, now))
    .toEqual({ until: 30_000, status: 429, mandatoryUntil: 5_000 })
})

test("synthetic cooldown exposes only the remaining mandatory Retry-After floor", () => {
  let now = 0
  const traffic = new RetryTraffic()
  const advisory = new GatewayRetry({ traffic, now: () => now })
  const first = advisory.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  advisory.dispatched(first)
  advisory.failed(first, 429, new Headers({ "retry-after": "3600" }), "rate-limit", "requests", { forecast: true })

  const mandatory = new GatewayRetry({ traffic, now: () => now })
  const second = mandatory.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  mandatory.dispatched(second)
  mandatory.failed(second, 429, new Headers({ "retry-after": "5" }), "rate-limit", "requests")

  const fresh = new GatewayRetry({ traffic, now: () => now })
  const key = fresh.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  expect(fresh.canDispatch(key)).toBe(false)
  now = 1_000
  const publicFloor = fresh.cooldownFailure()!
  expect(publicFloor.status).toBe(429)
  expect(publicFloor.headers.get("retry-after")).toBe("4")

  now = 6_000
  const advisoryGate = fresh.cooldownFailure()!
  expect(advisoryGate.status).toBe(503)
  expect(advisoryGate.headers.get("retry-after")).toBeNull()
})

test("synthetic hint ignores internal-scope mandatory floors", () => {
  let now = 0
  const traffic = new RetryTraffic()
  const target = { owner: "owner", provider: "provider", model: "model", credential: "credential", accountId: "account", endpoint: "https://api.example.test/v1" }
  const advisory = new GatewayRetry({ traffic, now: () => now })
  const first = advisory.key(target.owner, target.provider, target.model, target.credential, { accountId: "account", endpoint: "https://api.example.test/v1" })
  advisory.dispatched(first)
  advisory.failed(first, 429, new Headers({ "retry-after": "3600" }), "rate-limit", "requests", { forecast: true })
  const mandatory = new GatewayRetry({ traffic, now: () => now })
  const second = mandatory.key(target.owner, target.provider, target.model, target.credential, { accountId: "account", endpoint: "https://api.example.test/v1" })
  mandatory.dispatched(second)
  mandatory.failed(second, 429, new Headers({ "retry-after": "5" }), "rate-limit", "requests")
  // Internal model-scope floor (status null) must not extend the public hint.
  traffic.defer(target, "model", null, 20_000, 0, 0)

  const fresh = new GatewayRetry({ traffic, now: () => now })
  const key = fresh.key(target.owner, target.provider, target.model, target.credential, { accountId: "account", endpoint: "https://api.example.test/v1" })
  expect(fresh.canDispatch(key)).toBe(false)
  now = 1_000
  const publicFloor = fresh.cooldownFailure()!
  expect(publicFloor.status).toBe(429)
  expect(publicFloor.headers.get("retry-after")).toBe("4")

  now = 6_000
  const internalOnly = fresh.cooldownFailure()!
  expect(internalOnly.status).toBe(503)
  expect(internalOnly.headers.get("retry-after")).toBeNull()
  // Admission still respects the internal floor via mandatoryUntil().
  expect(traffic.mandatoryUntil(target, now)).toBe(20_000)
})

test("advisory-only cooldown remains synthetic without a public Retry-After", () => {
  const traffic = new RetryTraffic()
  const source = new GatewayRetry({ traffic, now: () => 0 })
  const sourceKey = source.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  source.dispatched(sourceKey)
  source.failed(sourceKey, 429, new Headers({ "retry-after": "3600" }), "rate-limit", "requests", { forecast: true })

  const fresh = new GatewayRetry({ traffic, now: () => 1_000 })
  const key = fresh.key("owner", "provider", "model", "credential", { accountId: "account", endpoint: "https://api.example.test/v1" })
  expect(fresh.canDispatch(key)).toBe(false)
  const synthetic = fresh.cooldownFailure()!
  expect(synthetic.status).toBe(503)
  expect(synthetic.headers.get("retry-after")).toBeNull()
})
