import { describe, expect, test } from "bun:test"
import { retryScope, RetryTraffic, retryTraffic, sameRetryScope, type RetryTarget } from "./retry-traffic"
import type { FailureDimension, UpstreamFailureClass } from "./retry-failure"

const base: RetryTarget = {
  owner: "workspace-a",
  provider: "provider-a",
  model: "model-a",
  credential: "secret-credential-a",
  accountId: "account-a",
  endpoint: "https://api.example.test/v1",
}

function target(overrides: Partial<RetryTarget> = {}): RetryTarget {
  return { ...base, ...overrides }
}

describe("retryScope", () => {
  test("produces stable JSON scopes without raw secrets and isolates workspaces", () => {
    const secretTarget = target({ credential: "raw-secret-credential", accountId: "raw-account-id" })
    for (const kind of ["quota", "credential", "model", "cooldown", "rate-limit", "retryable", "non-retryable"] as const) {
      const scope = retryScope(secretTarget, kind)
      expect(() => JSON.parse(scope)).not.toThrow()
      expect(scope).not.toContain("raw-secret-credential")
      expect(scope).not.toContain("raw-account-id")
      expect(retryScope(target({ credential: "raw-secret-credential", accountId: "raw-account-id" }), kind)).toBe(scope)
      expect(retryScope({ ...secretTarget, owner: "workspace-b" }, kind)).not.toBe(scope)
    }
    const endpointWithSecret = retryScope(target({ endpoint: "https://user:pass@api.example.test/v1" }), "retryable")
    expect(endpointWithSecret).not.toContain("user")
    expect(endpointWithSecret).not.toContain("pass")
    expect(endpointWithSecret).toBe(retryScope(base, "retryable"))
    const endpointWithQuerySecret = retryScope(target({ endpoint: "https://api.example.test/v1?key=raw-secret-credential#fragment" }), "retryable")
    expect(endpointWithQuerySecret).not.toContain("raw-secret-credential")
    expect(endpointWithQuerySecret).toBe(retryScope(base, "retryable"))
    const invalidWithSecret = retryScope(target({ endpoint: "https://user:pass@[invalid/v1?key=raw-secret-credential" }), "retryable")
    expect(invalidWithSecret).not.toContain("user")
    expect(invalidWithSecret).not.toContain("pass")
    expect(invalidWithSecret).not.toContain("raw-secret-credential")
  })

  test("shares credential scopes across models and model scopes across credentials", () => {
    expect(retryScope(target({ model: "model-b" }), "credential")).toBe(retryScope(base, "credential"))
    expect(retryScope(target({ credential: "secret-credential-b" }), "credential")).not.toBe(retryScope(base, "credential"))
    expect(retryScope(target({ provider: "provider-b" }), "credential")).not.toBe(retryScope(base, "credential"))

    expect(retryScope(target({ credential: "secret-credential-b" }), "model")).toBe(retryScope(base, "model"))
    expect(retryScope(target({ model: "model-b" }), "model")).not.toBe(retryScope(base, "model"))
    expect(retryScope(target({ provider: "provider-b" }), "model")).not.toBe(retryScope(base, "model"))
  })

  test("shares quota and rate-limit scopes by account or conservatively by upstream", () => {
    for (const kind of ["quota", "rate-limit"] as const) {
      expect(retryScope(target({ model: "model-b", credential: "secret-credential-b" }), kind))
        .toBe(retryScope(base, kind))
      expect(retryScope(target({ accountId: "account-b" }), kind)).not.toBe(retryScope(base, kind))
      expect(retryScope(target({ accountId: undefined }), kind)).not.toBe(retryScope(base, kind))
      expect(retryScope(target({ accountId: undefined, model: "model-b", credential: "secret-credential-b" }), kind))
        .toBe(retryScope(target({ accountId: undefined }), kind))
      expect(retryScope(target({ accountId: undefined, endpoint: "https://other.example.test/v1" }), kind))
        .not.toBe(retryScope(target({ accountId: undefined }), kind))
      expect(retryScope(target({ endpoint: "HTTPS://API.EXAMPLE.TEST:443/v1///" }), kind))
        .toBe(retryScope(target({ endpoint: "https://api.example.test/v1" }), kind))
      expect(retryScope(target({ endpoint: "https://api.example.test" }), kind))
        .toBe(retryScope(target({ endpoint: "https://api.example.test/v1" }), kind))
      expect(retryScope(target({ endpoint: "https://api.example.test/v1/other" }), kind))
        .not.toBe(retryScope(target({ endpoint: "https://api.example.test/v1" }), kind))
      expect(retryScope(target({ endpoint: "https://api.example.test/v2" }), kind))
        .not.toBe(retryScope(target({ endpoint: "https://api.example.test/v1" }), kind))
    }
  })

  test("shares retryable overload scopes by endpoint and falls back to provider", () => {
    const endpointTarget = target({ endpoint: "https://overload.example.test/v1/" })
    const shared = target({
      provider: "provider-b",
      model: "model-b",
      credential: "secret-credential-b",
      accountId: "account-b",
      endpoint: "https://overload.example.test/v1",
    })
    expect(retryScope(shared, "retryable")).toBe(retryScope(endpointTarget, "retryable"))
    expect(retryScope(target({ endpoint: "https://other.example.test/v1" }), "retryable"))
      .not.toBe(retryScope(endpointTarget, "retryable"))

    for (const path of ["", "/", "/v1", "/v1/", "/v1/chat/completions", "/v1/responses", "/v1/messages"]) {
      expect(retryScope(target({ endpoint: `https://overload.example.test${path}` }), "retryable"))
        .toBe(retryScope(endpointTarget, "retryable"))
    }
    expect(retryScope(target({ endpoint: "https://overload.example.test/team" }), "retryable"))
      .toBe(retryScope(target({ endpoint: "https://overload.example.test/team/v1/chat/completions" }), "retryable"))
    expect(retryScope(target({ endpoint: "https://overload.example.test/team-b" }), "retryable"))
      .not.toBe(retryScope(target({ endpoint: "https://overload.example.test/team" }), "retryable"))
    expect(retryScope(target({ endpoint: undefined }), "retryable"))
      .toBe(retryScope(target({ endpoint: "   " }), "retryable"))
    expect(retryScope(target({ endpoint: undefined, provider: "provider-b" }), "retryable"))
      .not.toBe(retryScope(target({ endpoint: undefined }), "retryable"))
  })
})

describe("sameRetryScope", () => {
  test("requires both known accounts to differ for quota and rate-limit independence", () => {
    for (const kind of ["quota", "rate-limit"] as const) {
      const left = target({ accountId: "account-a" })
      const other = target({ accountId: "account-b" })
      const missing = target({ accountId: undefined })
      const blank = target({ accountId: "  " })
      expect(sameRetryScope(left, other, kind)).toBe(false)
      expect(sameRetryScope(other, left, kind)).toBe(false)
      expect(sameRetryScope(left, missing, kind)).toBe(true)
      expect(sameRetryScope(missing, left, kind)).toBe(true)
      expect(sameRetryScope(left, blank, kind)).toBe(true)
      expect(sameRetryScope(blank, other, kind)).toBe(true)
      expect(sameRetryScope(left, target({ accountId: " account-a ", model: "model-b", credential: "secret-credential-b" }), kind)).toBe(true)
      expect(sameRetryScope(left, target({ accountId: "account-b", endpoint: "https://other.example.test/v1" }), kind)).toBe(false)
      expect(sameRetryScope(left, target({ accountId: "account-a", owner: "workspace-b" }), kind)).toBe(false)
      expect(sameRetryScope(target({ accountId: undefined, endpoint: "https://api.example.test/chat/completions" }), missing, kind)).toBe(true)
    }
  })

  test("matches other kinds by retryScope", () => {
    expect(sameRetryScope(base, target({ provider: "alias", accountId: "other" }), "cooldown")).toBe(true)
    expect(sameRetryScope(base, target({ endpoint: "https://other.example.test" }), "cooldown")).toBe(false)
    expect(sameRetryScope(base, target({ model: "model-b" }), "credential")).toBe(true)
    expect(sameRetryScope(base, target({ model: "model-b" }), "model")).toBe(false)
    expect(sameRetryScope(base, target({ endpoint: "https://other.example.test/v1" }), "retryable")).toBe(false)
  })

  test("tokens rate-limit scopes are per model while requests stay account-wide", () => {
    const left = target({ accountId: "account-a" })
    const otherModel = target({ accountId: "account-a", model: "model-b", credential: "secret-b" })
    expect(sameRetryScope(left, otherModel, "rate-limit", "tokens")).toBe(false)
    expect(sameRetryScope(left, otherModel, "rate-limit", "requests")).toBe(true)
    expect(sameRetryScope(left, left, "rate-limit", "tokens")).toBe(true)
    expect(retryScope(left, "rate-limit", "tokens")).not.toBe(retryScope(otherModel, "rate-limit", "tokens"))
    expect(retryScope(left, "rate-limit")).toBe(retryScope(otherModel, "rate-limit"))
  })
})

describe("RetryTraffic cooldowns", () => {
  test("mandatory Retry-After remains uncapped and stale cohort hints become stored floors", () => {
    const traffic = new RetryTraffic()
    const first = traffic.defer(base, "rate-limit", 429, 3_600_000, 0)
    expect(first).toBe(3_600_000)
    expect(traffic.cooldown(base, 3_599_999)).toEqual({ until: 3_600_000, status: 429 })
    expect(traffic.cooldown(base, 3_600_000)).toBeUndefined()

    // A response sent before the original expiry cannot restart it. Its own
    // explicit minimum is still returned in full to the response owner.
    expect(traffic.defer(base, "rate-limit", 429, 7_230_000, 3_630_000, 0)).toBe(7_230_000)
    expect(traffic.cooldown(base, 3_630_000)).toEqual({ until: 7_230_000, status: 429 })

    expect(traffic.defer(base, "rate-limit", 429, 7_200_000, 3_600_000, 3_600_000)).toBe(7_230_000)
    expect(traffic.cooldown(base, 7_199_999)).toEqual({ until: 7_230_000, status: 429 })
  })

  test("stores explicit mandatory holds beyond 31 days", () => {
    const traffic = new RetryTraffic()
    const now = 100
    const until = traffic.defer(base, "quota", null, now + 40 * 24 * 60 * 60_000, now)
    expect(until).toBe(now + 40 * 24 * 60 * 60_000)
    expect(traffic.cooldown(base, until - 1)).toEqual({ until, status: null })
  })

  test("keeps a mandatory short hint intact", () => {
    const traffic = new RetryTraffic()
    const reject = (now: number, delay: number) => traffic.defer(base, "retryable", 503, now + delay, now) - now
    expect(reject(0, 8_000)).toBe(8_000)
    expect(reject(8_000, 45_000)).toBe(45_000)
    expect(traffic.cooldown(base, 53_000)).toBeUndefined()
  })

  test("expires lazily and keeps the longest active deferral and status", () => {
    const traffic = new RetryTraffic()
    traffic.dispatched(base.owner, false, 100)
    expect(traffic.cooldown(base, 100)).toBeUndefined()

    traffic.defer(base, "rate-limit", 429, 1_000, 100)
    expect(traffic.cooldown(base, 999)).toEqual({ until: 1_000, status: 429 })
    expect(traffic.cooldown(base, 1_000)).toBeUndefined()

    traffic.defer(base, "rate-limit", 429, 2_000, 100)
    traffic.defer(base, "rate-limit", 402, 1_500, 100)
    expect(traffic.cooldown(base, 100)).toEqual({ until: 2_000, status: 402 })
    traffic.defer(base, "rate-limit", 503, 3_000, 100)
    expect(traffic.cooldown(base, 100)).toEqual({ until: 3_000, status: 503 })

    traffic.defer(base, "rate-limit", 400, 50, 100)
    traffic.defer(base, "rate-limit", 400, Number.NaN, 100)
    expect(traffic.cooldown(base, 100)).toEqual({ until: 3_000, status: 503 })
  })

  test("blocks targets sharing credential, model, account or endpoint scopes but not unrelated workspaces", () => {
    const credentialTraffic = new RetryTraffic()
    credentialTraffic.defer(target({ model: "model-a", credential: "credential-a" }), "credential", 401, 500, 0)
    expect(credentialTraffic.cooldown(target({ model: "model-b", credential: "credential-a" }), 10))
      .toEqual({ until: 500, status: 401 })
    expect(credentialTraffic.cooldown(target({ model: "model-b", credential: "credential-b" }), 10)).toBeUndefined()
    expect(credentialTraffic.cooldown(target({ owner: "workspace-b", model: "model-b", credential: "credential-a" }), 10))
      .toBeUndefined()

    const modelTraffic = new RetryTraffic()
    modelTraffic.defer(target({ model: "model-a", credential: "credential-a" }), "model", 400, 600, 0)
    expect(modelTraffic.cooldown(target({ model: "model-a", credential: "credential-b" }), 10))
      .toEqual({ until: 600, status: 400 })
    expect(modelTraffic.cooldown(target({ model: "model-b", credential: "credential-a" }), 10)).toBeUndefined()

    const quotaTraffic = new RetryTraffic()
    quotaTraffic.defer(target({ accountId: "account-a", model: "model-a", credential: "credential-a" }), "quota", 402, 700, 0)
    expect(quotaTraffic.cooldown(target({ accountId: "account-a", model: "model-b", credential: "credential-b" }), 10))
      .toEqual({ until: 700, status: 402 })
    expect(quotaTraffic.cooldown(target({ accountId: "account-b", model: "model-a", credential: "credential-a" }), 10))
      .toBeUndefined()

    const sharedQuotaTraffic = new RetryTraffic()
    sharedQuotaTraffic.defer(target({ accountId: undefined, model: "model-a", credential: "credential-a" }), "rate-limit", 429, 800, 0)
    expect(sharedQuotaTraffic.cooldown(target({ accountId: undefined, model: "model-b", credential: "credential-b" }), 10))
      .toEqual({ until: 800, status: 429 })
    expect(sharedQuotaTraffic.cooldown(target({ accountId: undefined, provider: "provider-b", endpoint: undefined }), 10))
      .toBeUndefined()

    const endpointTraffic = new RetryTraffic()
    endpointTraffic.defer(target({ endpoint: "https://shared.example.test/v1" }), "retryable", 503, 900, 0)
    expect(endpointTraffic.cooldown(target({
      provider: "provider-b",
      model: "model-b",
      credential: "credential-b",
      accountId: "account-b",
      endpoint: "https://shared.example.test/v1/",
    }), 10)).toEqual({ until: 900, status: 503 })
    expect(endpointTraffic.cooldown(target({ endpoint: "https://other.example.test/v1" }), 10)).toBeUndefined()
    expect(endpointTraffic.cooldown(target({
      owner: "workspace-b",
      endpoint: "https://shared.example.test/v1",
    }), 10)).toBeUndefined()
  })

  test("blocks mixed known and missing account ids at the same endpoint in both directions", () => {
    for (const kind of ["quota", "rate-limit"] as const) {
      const known = target({ accountId: "account-a" })
      const otherKnown = target({ accountId: "account-b" })
      const missing = target({ accountId: undefined })
      const traffic = new RetryTraffic()
      traffic.defer(known, kind, 429, 1_000, 0)
      expect(traffic.cooldown(missing, 10)).toEqual({ until: 1_000, status: 429 })
      expect(traffic.cooldown(otherKnown, 10)).toBeUndefined()
      expect(traffic.cooldown(target({ accountId: undefined, endpoint: "https://other.example.test/v1" }), 10)).toBeUndefined()
      expect(traffic.cooldown(target({ accountId: undefined, owner: "workspace-b" }), 10)).toBeUndefined()
      expect(traffic.cooldown(known, 1_000)).toBeUndefined()
      expect(traffic.cooldown(missing, 1_000)).toBeUndefined()

      const reverse = new RetryTraffic()
      reverse.defer(target({ accountId: undefined, endpoint: "https://api.example.test/v1/chat/completions" }), kind, 402, 1_000, 0)
      expect(reverse.cooldown(target({ accountId: "account-a", endpoint: "https://api.example.test/v1///" }), 10))
        .toEqual({ until: 1_000, status: 402 })
      expect(reverse.cooldown(otherKnown, 10)).toEqual({ until: 1_000, status: 402 })
      expect(reverse.cooldown(target({ accountId: "account-a", endpoint: "https://other.example.test/v1" }), 10)).toBeUndefined()
      expect(reverse.cooldown(known, 1_000)).toBeUndefined()
    }

    const longest = new RetryTraffic()
    longest.defer(target({ accountId: "account-a" }), "rate-limit", 429, 2_000, 0)
    longest.defer(target({ accountId: "account-b" }), "rate-limit", 503, 3_000, 0)
    expect(longest.cooldown(target({ accountId: undefined }), 10)).toEqual({ until: 3_000, status: 503 })
    expect(longest.cooldown(target({ accountId: "account-c" }), 10)).toBeUndefined()
    expect(longest.cooldown(target({ accountId: "account-a" }), 10)).toEqual({ until: 2_000, status: 429 })
  })

  test("returns the longest overlapping scope cooldown and expires scopes independently", () => {
    const traffic = new RetryTraffic()
    const exact = target({ credential: "credential-a" })
    const sibling = target({ credential: "credential-b" })
    traffic.defer(exact, "model", 400, 1_000, 0)
    traffic.defer(exact, "retryable", 503, 500, 0)
    expect(traffic.cooldown(sibling, 400)).toEqual({ until: 1_000, status: 400 })
    expect(traffic.cooldown(sibling, 600)).toEqual({ until: 1_000, status: 400 })
    expect(traffic.cooldown(sibling, 1_000)).toBeUndefined()

    traffic.defer(exact, "retryable", 503, 2_000, 0)
    expect(traffic.cooldown(sibling, 300)).toEqual({ until: 2_000, status: 503 })
    expect(traffic.cooldown(exact, 1_500)).toEqual({ until: 2_000, status: 503 })
    expect(traffic.cooldown(exact, 2_000)).toBeUndefined()
  })

  test("bounds cooldown memory per workspace without disturbing another workspace", () => {
    const traffic = new RetryTraffic()
    for (let index = 0; index < 400; index++) {
      traffic.defer(target({
        model: `model-${index}`,
        credential: `credential-${index}`,
        endpoint: `https://endpoint-${index}.example.test/v1`,
      }), "retryable", 503, 10_000 + index, 0)
    }
    traffic.defer(target({ owner: "workspace-b", endpoint: "https://workspace-b.example.test/v1" }), "retryable", 429, 500, 0)
    expect(traffic.cooldown(target({
      owner: "workspace-b",
      endpoint: "https://workspace-b.example.test/v1",
    }), 100)).toEqual({ until: 500, status: 429 })
    expect(traffic.cooldown(target({
      model: "model-399",
      credential: "credential-399",
      endpoint: "https://endpoint-399.example.test/v1",
    }), 100)).toEqual({ until: 10_399, status: 503 })
  })

  test("advisory forecasts confirm a fixed aligned reset and use median deadline", () => {
    const traffic = new RetryTraffic()
    const forecast = (now: number, remaining: number) => traffic.defer(base, "rate-limit", 429, now + remaining, now, now, { dimension: "requests", forecast: true })

    expect(forecast(0, 3_600_000)).toBe(30_000)
    expect(forecast(30_000, 3_570_000)).toBe(90_000)
    expect(forecast(90_000, 3_510_000)).toBe(3_600_000)
    expect(traffic.cooldown(base, 3_599_999)).toEqual({ until: 3_600_000, status: null })
    expect(traffic.cooldown(base, 3_600_000)).toBeUndefined()
  })

  test("simultaneous forecasts dispatched before the episode do not confirm it", () => {
    const traffic = new RetryTraffic()
    const forecast = () => traffic.defer(base, "rate-limit", null, 3_601_000, 1_000, 0, { dimension: "requests", forecast: true })
    expect(forecast()).toBe(31_000)
    expect(forecast()).toBe(31_000)
    expect(forecast()).toBe(31_000)
    expect(traffic.cooldown(base, 30_999)).toEqual({ until: 31_000, status: null })
  })

  test("same-tick forecast responses stay in the first evidence cohort", () => {
    const traffic = new RetryTraffic()
    const forecast = () => traffic.defer(base, "rate-limit", 429, 3_600_000, 0, 0, { dimension: "requests", forecast: true })

    expect(forecast()).toBe(30_000)
    expect(forecast()).toBe(30_000)
    expect(forecast()).toBe(30_000)
    expect(traffic.cooldown(base, 0)).toEqual({ until: 30_000, status: null })
  })

  test("shifting advisory countdowns conflict and back off instead of confirming", () => {
    const traffic = new RetryTraffic()
    const forecast = (now: number) => traffic.defer(base, "rate-limit", 429, now + 3_600_000, now, now, { dimension: "requests", forecast: true })
    expect(forecast(0)).toBe(30_000)
    expect(forecast(30_000)).toBe(150_000)
    expect(forecast(150_000)).toBe(390_000)
    expect(traffic.cooldown(base, 150_000)).toEqual({ until: 390_000, status: null })
  })

  test("forecast probe schedule honors an existing mandatory floor", () => {
    const traffic = new RetryTraffic()
    traffic.defer(base, "rate-limit", 429, 60_000, 0)
    expect(traffic.defer(base, "rate-limit", 429, 3_600_000, 0, 0, { dimension: "requests", forecast: true })).toBe(60_000)
  })

  test("class-specific no-hint schedules cover request, token, parallel, overload, and quota episodes", () => {
    const cases: Array<{ kind: UpstreamFailureClass; dimension?: FailureDimension; expected: number[] }> = [
      { kind: "rate-limit" as const, dimension: "requests", expected: [1, 2, 4, 8, 16, 32, 60].map(value => value * 1_000) },
      { kind: "rate-limit" as const, dimension: "tokens", expected: [1, 2, 4, 8, 16, 32, 60].map(value => value * 1_000) },
      { kind: "rate-limit" as const, dimension: "parallel", expected: [250, 500, 1_000, 2_000, 4_000, 5_000] },
      { kind: "retryable" as const, dimension: undefined, expected: [500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000] },
      { kind: "quota" as const, dimension: undefined, expected: [30_000, 60_000, 300_000, 900_000, 3_600_000] },
    ]
    for (const { kind, dimension, expected } of cases) {
      const traffic = new RetryTraffic()
      let now = 0
      for (const delay of expected) {
        const until = traffic.defer(base, kind, null, now, now, now, { dimension })
        expect(until - now).toBe(delay)
        now = until
      }
    }
  })

  test("no-hint streak resets after exact-scope recovery or five idle minutes", () => {
    const recovered = new RetryTraffic()
    expect(recovered.defer(base, "rate-limit", 429, 0, 0)).toBe(1_000)
    recovered.succeeded(base, 1_000)
    expect(recovered.defer(base, "rate-limit", 429, 1_000, 1_000)).toBe(2_000)

    const idle = new RetryTraffic()
    expect(idle.defer(base, "rate-limit", 429, 0, 0)).toBe(1_000)
    expect(idle.defer(base, "rate-limit", 429, 301_000, 301_000)).toBe(302_000)
  })

  test("probe lease is single-flight, expires after five minutes, and releases on rejection", () => {
    const traffic = new RetryTraffic()
    traffic.defer(base, "rate-limit", 429, 1_000, 0)
    expect(traffic.hasEpisode(base, "rate-limit", 999)).toBe(false)
    expect(traffic.hasEpisode(base, "rate-limit", 1_000)).toBe(true)
    const first = traffic.tryClaimProbe(base, "rate-limit", 1_000)!
    expect(first).toBeDefined()
    expect(traffic.tryClaimProbe(base, "rate-limit", 1_000)).toBeUndefined()
    expect(traffic.probeHeld(base, "rate-limit", 1_000)).toBe(true)
    expect(traffic.probeHeld(base, "rate-limit", 301_000)).toBe(false)
    const second = traffic.tryClaimProbe(base, "rate-limit", 301_000)!
    traffic.succeeded(base, 301_000)
    expect(traffic.probeHeld(base, "rate-limit", 301_000)).toBe(true)
    expect(traffic.probeHeld(base, "rate-limit", 601_000)).toBe(false)

    traffic.defer(base, "rate-limit", 429, 302_000, 301_000)
    const third = traffic.tryClaimProbe(base, "rate-limit", 302_000)!
    traffic.defer(base, "rate-limit", 429, 303_000, 302_000, 302_000)
    expect(traffic.probeHeld(base, "rate-limit", 302_000)).toBe(false)
    traffic.releaseProbe(first)
    traffic.releaseProbe(second)
    traffic.releaseProbe(third)
  })

  test("successful probe keeps its expired episode until the lease is released", () => {
    const traffic = new RetryTraffic()
    traffic.defer(base, "rate-limit", 429, 1_000, 0)
    const lease = traffic.tryClaimProbe(base, "rate-limit", 1_000)!
    expect(lease).toBeDefined()

    traffic.succeeded(base, 1_000)
    expect(traffic.probeHeld(base, "rate-limit", 1_000)).toBe(true)
    expect(traffic.hasEpisode(base, "rate-limit", 1_000)).toBe(true)
    expect(traffic.tryClaimProbe(base, "rate-limit", 1_000)).toBeUndefined()

    traffic.releaseProbe(lease)
    expect(traffic.hasEpisode(base, "rate-limit", 1_000)).toBe(false)
  })

  test("history pruning keeps a successful probe tombstone while its lease is live", () => {
    const traffic = new RetryTraffic()
    traffic.defer(base, "rate-limit", 429, 1_000, 0)
    const lease = traffic.tryClaimProbe(base, "rate-limit", 300_000)!
    expect(lease).toBeDefined()

    traffic.succeeded(base, 300_000, 300_000)
    expect(traffic.hasEpisode(base, "rate-limit", 301_000)).toBe(true)
    expect(traffic.probeHeld(base, "rate-limit", 301_000)).toBe(true)
    expect(traffic.tryClaimProbe(base, "rate-limit", 301_000)).toBeUndefined()

    traffic.releaseProbe(lease, 301_000)
    expect(traffic.hasEpisode(base, "rate-limit", 301_000)).toBe(false)
  })

  test("overlapping unknown-account episodes share one probe lease across known accounts", () => {
    const traffic = new RetryTraffic()
    const unknown = target({ accountId: undefined })
    const firstAccount = target({ accountId: "account-one" })
    const secondAccount = target({ accountId: "account-two" })
    traffic.defer(unknown, "rate-limit", null, 1_000, 0)

    const first = traffic.tryClaimProbe(firstAccount, "rate-limit", 1_000)
    expect(first).toBeDefined()
    expect(traffic.tryClaimProbe(secondAccount, "rate-limit", 1_000)).toBeUndefined()
    expect(traffic.probeHeld(secondAccount, "rate-limit", 1_000)).toBe(true)
    traffic.releaseProbe(first!)
    expect(traffic.probeHeld(secondAccount, "rate-limit", 1_000)).toBe(false)
  })

  test("a late outcome cannot release a probe claimed after its dispatch", () => {
    const traffic = new RetryTraffic()
    traffic.defer(base, "rate-limit", null, 1_000, 0)
    const lease = traffic.tryClaimProbe(base, "rate-limit", 1_000)!
    traffic.defer(base, "rate-limit", 429, 2_000, 1_100, 900)
    expect(traffic.probeHeld(base, "rate-limit", 1_100)).toBe(true)
    traffic.releaseProbe(lease)
  })
})

describe("RetryTraffic retry amplification", () => {
  test("checks without charging and allows a burst of ten additional dispatches", () => {
    const traffic = new RetryTraffic()
    for (let index = 0; index < 20; index++) expect(traffic.canRetry("workspace-a", 0)).toBe(true)
    for (let index = 0; index < 10; index++) {
      expect(traffic.canRetry("workspace-a", 0)).toBe(true)
      traffic.dispatched("workspace-a", true, 0)
    }
    expect(traffic.canRetry("workspace-a", 0)).toBe(false)
    traffic.dispatched("workspace-a", true, 0)
    expect(traffic.canRetry("workspace-a", 0)).toBe(false)
  })

  test("does not charge fresh dispatches and restores one token per ten fresh dispatches", () => {
    const traffic = new RetryTraffic()
    traffic.dispatched("workspace-a", false, 0)
    for (let index = 0; index < 10; index++) traffic.dispatched("workspace-a", true, 0)
    expect(traffic.canRetry("workspace-a", 0)).toBe(false)

    traffic.dispatched("workspace-a", false, 0)
    expect(traffic.canRetry("workspace-a", 0)).toBe(false)
    for (let index = 0; index < 7; index++) traffic.dispatched("workspace-a", false, 0)
    expect(traffic.canRetry("workspace-a", 0)).toBe(false)
    traffic.dispatched("workspace-a", false, 0)
    expect(traffic.canRetry("workspace-a", 0)).toBe(true)
    traffic.dispatched("workspace-a", true, 0)
    expect(traffic.canRetry("workspace-a", 0)).toBe(false)

    const fresh = new RetryTraffic()
    for (let index = 0; index < 20; index++) fresh.dispatched("workspace-c", false, 0)
    for (let index = 0; index < 10; index++) fresh.dispatched("workspace-c", true, 0)
    expect(fresh.canRetry("workspace-c", 0)).toBe(false)
  })

  test("refills gradually by elapsed time without banking time while full", () => {
    const traffic = new RetryTraffic()
    for (let index = 0; index < 10; index++) traffic.dispatched("workspace-a", true, 0)
    expect(traffic.canRetry("workspace-a", 9_999)).toBe(false)
    expect(traffic.canRetry("workspace-a", 10_000)).toBe(true)
    expect(traffic.canRetry("workspace-a", 10_000)).toBe(true)
    traffic.dispatched("workspace-a", true, 10_000)
    expect(traffic.canRetry("workspace-a", 10_000)).toBe(false)
    expect(traffic.canRetry("workspace-a", 19_999)).toBe(false)
    expect(traffic.canRetry("workspace-a", 20_000)).toBe(true)

    const capped = new RetryTraffic()
    for (let index = 0; index < 10; index++) capped.dispatched("workspace-b", true, 100)
    expect(capped.canRetry("workspace-b", 100 + 10_000 * 20)).toBe(true)
    for (let index = 0; index < 10; index++) capped.dispatched("workspace-b", true, 100 + 10_000 * 20)
    expect(capped.canRetry("workspace-b", 100 + 10_000 * 20)).toBe(false)
    capped.dispatched("workspace-b", true, 100 + 10_000 * 20)
    expect(capped.canRetry("workspace-b", 100 + 10_000 * 20)).toBe(false)

    const noBanking = new RetryTraffic()
    noBanking.dispatched("workspace-c", false, 0)
    noBanking.dispatched("workspace-c", false, 100_000)
    for (let index = 0; index < 10; index++) noBanking.dispatched("workspace-c", true, 100_000)
    expect(noBanking.canRetry("workspace-c", 105_000)).toBe(false)
    expect(noBanking.canRetry("workspace-c", 110_000)).toBe(true)
  })

  test("isolates retry budgets per workspace and exports a singleton", () => {
    const traffic = new RetryTraffic()
    for (let index = 0; index < 10; index++) traffic.dispatched("workspace-a", true, 0)
    expect(traffic.canRetry("workspace-a", 0)).toBe(false)
    expect(traffic.canRetry("workspace-b", 0)).toBe(true)
    for (let index = 0; index < 10; index++) traffic.dispatched("workspace-b", true, 0)
    expect(traffic.canRetry("workspace-b", 0)).toBe(false)
    expect(traffic.canRetry("workspace-a", 10_000)).toBe(true)
    expect(retryTraffic).toBeInstanceOf(RetryTraffic)
  })
})

test("tokens cooldown blocks only the exhausted model (per-model TPM)", () => {
  const traffic = new RetryTraffic()
  const modelA = target({ accountId: "account-a" })
  const modelB = target({ accountId: "account-a", model: "model-b", credential: "secret-b" })
  traffic.defer(modelA, "rate-limit", 429, 60_000, 0, 0, { dimension: "tokens" })
  expect(traffic.cooldown(modelA, 1_000)?.until).toBe(60_000)
  expect(traffic.cooldown(modelB, 1_000)).toBeUndefined()
  expect(traffic.mandatoryUntil(modelB, 1_000)).toBe(0)
  // A requests-dimension rejection on the same account stays account-wide.
  traffic.defer(modelA, "rate-limit", 429, 60_000, 0, 0, { dimension: "requests" })
  expect(traffic.cooldown(modelB, 1_000)?.until).toBe(60_000)
})
