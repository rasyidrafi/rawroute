import { createHash } from "node:crypto"
import type { FailureDimension, UpstreamFailureClass } from "./retry-failure"

const MAX_OWNERS = 1_024
const MAX_COOLDOWNS_PER_OWNER = 256
const RETRY_BURST = 10
const FRESH_DISPATCHES_PER_TOKEN = 10
const TOKEN_REFILL_MS = 10_000
const RETRY_AFTER_HISTORY_MS = 5 * 60_000
const PROBE_LEASE_MS = 300_000
const MAX_PROBES_PER_OWNER = 256
const FORECAST_PROBES_MS = [30_000, 60_000, 120_000, 240_000, 480_000, 900_000] as const
const REQUESTS_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000] as const
const PARALLEL_BACKOFF_MS = [250, 500, 1_000, 2_000, 4_000, 5_000] as const
const OVERLOAD_BACKOFF_MS = [500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const
const QUOTA_BACKOFF_MS = [30_000, 60_000, 300_000, 900_000, 3_600_000] as const

export function retryClock() {
  return performance.timeOrigin + performance.now()
}

export type RetryTarget = {
  owner: string
  provider: string
  model: string
  credential: string
  accountId?: string
  endpoint?: string
  keyFingerprint?: string
}

type QuotaScope = { endpoint: string; account?: string }
// A null status keeps the hint internal.
export type RetryCooldown = { until: number; status: number | null; mandatoryUntil?: number }
type ForecastState = {
  score: number
  evidenceAt: number
  firstEvidenceAt: number
  firstForecastAt: number
  initialRemainingMs: number
  dimension?: FailureDimension
  samples: number
  alignedComparisons: number
  forecasts: number[]
  probeStep: number
  confirmedUntil?: number
}
type Cooldown = RetryCooldown & {
  kind: UpstreamFailureClass
  quota?: QuotaScope
  since: number
  step: number
  mandatoryUntil?: number
  forecast?: ForecastState
  dimension?: FailureDimension
  model?: string
}
type ProbeLease = {
  id: string
  target: RetryTarget
  kind: UpstreamFailureClass
  claimedAt: number
  expiresAt: number
  episodeKeys: string[]
  succeededScopes: Map<string, Cooldown>
}
type OwnerState = {
  cooldowns: Map<string, Cooldown>
  probes: Map<string, ProbeLease>
  tokens: number
  lastRefillAt: number
  fresh: number
}
type ScopeCache = { endpoint?: string; credential?: string; accountId?: string }

function fingerprint(value: string) {
  return createHash("sha256").update(value).digest("hex")
}

function endpointScope(target: RetryTarget) {
  const raw = target.endpoint?.trim()
  if (!raw) return target.provider
  try {
    const url = new URL(raw)
    const path = url.pathname.replace(/\/+$/, "").replace(/\/(?:chat\/completions|responses|messages)$/, "")
    return `${url.protocol}//${url.host}${path.endsWith("/v1") ? path : `${path}/v1`}`
  } catch {
    return `invalid:${fingerprint(raw.replace(/\/+$/, ""))}`
  }
}

function quotaScope(target: RetryTarget, cache: ScopeCache): QuotaScope {
  const accountId = target.accountId?.trim()
  return {
    endpoint: cache.endpoint ??= endpointScope(target),
    account: accountId ? (cache.accountId ??= fingerprint(accountId)) : undefined,
  }
}

function sameQuotaScope(left: QuotaScope, right: QuotaScope): boolean {
  return left.endpoint === right.endpoint && (!left.account || !right.account || left.account === right.account)
}

function scope(target: RetryTarget, kind: UpstreamFailureClass, cache: ScopeCache, dimension?: FailureDimension): string {
  switch (kind) {
    case "credential":
      // Aliases and duplicate credential rows can authorize the same upstream request.
      if (target.keyFingerprint) return JSON.stringify([target.owner, kind, endpointScope(target), target.keyFingerprint])
      return JSON.stringify([target.owner, kind, target.provider, cache.credential ??= fingerprint(target.credential)])
    case "model":
      return JSON.stringify([target.owner, kind, target.provider, target.model])
    case "quota": {
      const identity = quotaScope(target, cache)
      return identity.account
        ? JSON.stringify([target.owner, kind, identity.endpoint, identity.account])
        : JSON.stringify([target.owner, kind, identity.endpoint])
    }
    case "rate-limit": {
      const identity = quotaScope(target, cache)
      // TPM limits are enforced per model by major providers (e.g. Fireworks
      // adaptive TPM): a tokens rejection must not block sibling models.
      if (dimension === "tokens") return identity.account
        ? JSON.stringify([target.owner, kind, identity.endpoint, identity.account, target.model])
        : JSON.stringify([target.owner, kind, identity.endpoint, target.model])
      return identity.account
        ? JSON.stringify([target.owner, kind, identity.endpoint, identity.account])
        : JSON.stringify([target.owner, kind, identity.endpoint])
    }
    case "cooldown":
    case "retryable":
      return JSON.stringify([target.owner, kind, cache.endpoint ??= endpointScope(target)])
    case "non-retryable":
      return JSON.stringify([
        target.owner, kind, target.provider, target.model,
        cache.credential ??= fingerprint(target.credential),
        cache.endpoint ??= endpointScope(target),
      ])
  }
}

function sameEntryScope(target: RetryTarget, kind: UpstreamFailureClass, key: string, entry: Cooldown, cache: ScopeCache) {
  return entry.quota
    ? (entry.dimension !== "tokens" || entry.model === target.model) && sameQuotaScope(entry.quota, quotaScope(target, cache))
    : key === scope(target, kind, cache, entry.dimension)
}

function scheduleFor(kind: UpstreamFailureClass, dimension?: FailureDimension) {
  if (kind === "quota" || dimension === "quota" || dimension === "billing") return QUOTA_BACKOFF_MS
  if (dimension === "parallel") return PARALLEL_BACKOFF_MS
  if (kind === "retryable" || dimension === "overload") return OVERLOAD_BACKOFF_MS
  if (kind === "rate-limit") return REQUESTS_BACKOFF_MS
  if (kind === "cooldown") return OVERLOAD_BACKOFF_MS
  return undefined
}

function clampDeadline(until: number) {
  return Math.min(until, Number.MAX_SAFE_INTEGER)
}

function median(values: number[]) {
  const ordered = [...values].sort((a, b) => a - b)
  return ordered[Math.floor(ordered.length / 2)] ?? 0
}

/** Stable scope for both request-local blocking and cross-request cooldowns. */
export function retryScope(target: RetryTarget, kind: UpstreamFailureClass, dimension?: FailureDimension): string {
  return scope(target, kind, {}, dimension)
}

/** Whether two targets can share a retry scope at the same time. */
export function sameRetryScope(left: RetryTarget, right: RetryTarget, kind: UpstreamFailureClass, dimension?: FailureDimension): boolean {
  if (kind !== "quota" && kind !== "rate-limit") return retryScope(left, kind, dimension) === retryScope(right, kind, dimension)
  if (kind === "rate-limit" && dimension === "tokens") return left.owner === right.owner && left.model === right.model && sameQuotaScope(quotaScope(left, {}), quotaScope(right, {}))
  return left.owner === right.owner && sameQuotaScope(quotaScope(left, {}), quotaScope(right, {}))
}

function applyRefill(state: OwnerState, now: number) {
  if (state.tokens >= RETRY_BURST) {
    if (now > state.lastRefillAt) state.lastRefillAt = now
    return
  }
  const elapsed = now - state.lastRefillAt
  if (!(elapsed > 0)) return
  const steps = Math.floor(elapsed / TOKEN_REFILL_MS)
  if (steps <= 0) return
  state.tokens = Math.min(RETRY_BURST, state.tokens + steps)
  if (state.tokens >= RETRY_BURST) state.lastRefillAt = now
  else state.lastRefillAt += steps * TOKEN_REFILL_MS
}

/** Process-local retry cooldowns and per-workspace retry amplification budget. */
export class RetryTraffic {
  private readonly owners = new Map<string, OwnerState>()
  private readonly probeOwners = new Map<string, string>()
  private nextProbeId = 0

  private ownerState(owner: string, now: number) {
    let state = this.owners.get(owner)
    if (state) {
      this.pruneProbes(state, now)
      this.owners.delete(owner)
      this.owners.set(owner, state)
      return state
    }
    state = { cooldowns: new Map(), probes: new Map(), tokens: RETRY_BURST, lastRefillAt: now, fresh: 0 }
    if (this.owners.size >= MAX_OWNERS) {
      let evict: string | undefined
      for (const [candidate, candidateState] of this.owners) {
        this.pruneProbes(candidateState, now)
        if (!candidateState.probes.size) { evict = candidate; break }
      }
      if (evict !== undefined) this.owners.delete(evict)
      else return state
    }
    this.owners.set(owner, state)
    return state
  }

  private pruneProbes(state: OwnerState, now: number) {
    for (const [id, lease] of state.probes) {
      if (lease.expiresAt > now) continue
      this.removeProbe(state, id, now)
    }
  }

  private removeProbe(state: OwnerState, id: string, now?: number) {
    const lease = state.probes.get(id)
    if (!lease) return
    state.probes.delete(id)
    this.probeOwners.delete(id)
    for (const [key, entry] of lease.succeededScopes) {
      if (state.cooldowns.get(key) === entry && !this.entryLeased(state, key, entry, now ?? Number.NEGATIVE_INFINITY, lease.target)) {
        state.cooldowns.delete(key)
      }
    }
  }

  private matchingEntries(target: RetryTarget, kind: UpstreamFailureClass, now: number) {
    const state = this.owners.get(target.owner)
    if (!state?.cooldowns.size) return [] as Array<[string, Cooldown]>
    const cache: ScopeCache = {}
    const matched: Array<[string, Cooldown]> = []
    for (const [key, entry] of state.cooldowns) {
      if (entry.until <= now && now - entry.until >= RETRY_AFTER_HISTORY_MS && !this.entryLeased(state, key, entry, now, target)) {
        state.cooldowns.delete(key)
        continue
      }
      if (entry.kind === kind && sameEntryScope(target, kind, key, entry, cache)) matched.push([key, entry])
    }
    return matched
  }

  private expiredEpisodeKeys(target: RetryTarget, kind: UpstreamFailureClass, now: number) {
    return this.matchingEntries(target, kind, now)
      .filter(([, entry]) => entry.until <= now)
      .map(([key]) => key)
  }

  private probeScopesOverlap(lease: ProbeLease, target: RetryTarget, kind: UpstreamFailureClass, episodeKeys: ReadonlySet<string>) {
    if (lease.kind !== kind) return false
    return sameRetryScope(lease.target, target, kind)
      || lease.episodeKeys.some(key => episodeKeys.has(key))
  }

  private entryLeased(state: OwnerState, key: string, entry: Cooldown, now: number, target?: RetryTarget) {
    const episodeKeys = new Set([key])
    return [...state.probes.values()].some(lease => lease.expiresAt > now && (
      lease.episodeKeys.includes(key)
      || (target !== undefined
        && sameEntryScope(target, entry.kind, key, entry, {})
        && this.probeScopesOverlap(lease, target, entry.kind, episodeKeys))
    ))
  }

  private releaseScopeProbes(owner: string, target: RetryTarget, kind: UpstreamFailureClass, dispatchedAt: number, episodeKeys: ReadonlySet<string>, now: number) {
    const state = this.owners.get(owner)
    if (!state) return
    for (const [id, lease] of state.probes) {
      if (lease.claimedAt > dispatchedAt || !this.probeScopesOverlap(lease, target, kind, episodeKeys)) continue
      this.removeProbe(state, id, now)
    }
  }

  cooldown(target: RetryTarget, now: number): RetryCooldown | undefined {
    const state = this.owners.get(target.owner)
    if (!state || !state.cooldowns.size) return undefined
    let longest: Cooldown | undefined
    const cache: ScopeCache = {}
    let quota: QuotaScope | undefined
    for (const [key, entry] of state.cooldowns) {
      if (entry.until <= now) {
        // Keep the last step briefly so a new rejection after expiry can confirm it.
        if (now - entry.until >= RETRY_AFTER_HISTORY_MS && !this.entryLeased(state, key, entry, now, target)) state.cooldowns.delete(key)
        continue
      }
      const matches = entry.quota
        ? (entry.dimension !== "tokens" || entry.model === target.model) && sameQuotaScope(entry.quota, quota ??= quotaScope(target, cache))
        : key === scope(target, entry.kind, cache, entry.dimension)
      if (matches && (!longest || entry.until > longest.until)) longest = entry
    }
    if (!longest) return undefined
    const mandatoryUntil = longest.mandatoryUntil ?? (longest.status !== null ? longest.until : undefined)
    return {
      until: longest.until,
      status: longest.status,
      ...(mandatoryUntil !== undefined && mandatoryUntil !== longest.until ? { mandatoryUntil } : {}),
    }
  }

  /** Earliest time allowed by explicit floors, independent of advisory gates. */
  mandatoryUntil(target: RetryTarget, now: number): number {
    return this.mandatoryFloor(target, now, false)
  }

  /** Mandatory floor from public-status entries only (safe for client hints). */
  publicMandatoryUntil(target: RetryTarget, now: number): number {
    return this.mandatoryFloor(target, now, true)
  }

  private mandatoryFloor(target: RetryTarget, now: number, publicOnly: boolean): number {
    const state = this.owners.get(target.owner)
    if (!state?.cooldowns.size) return 0
    const cache: ScopeCache = {}
    let quota: QuotaScope | undefined
    let latest = 0
    for (const [key, entry] of state.cooldowns) {
      if (entry.until <= now && now - entry.until >= RETRY_AFTER_HISTORY_MS && !this.entryLeased(state, key, entry, now, target)) {
        state.cooldowns.delete(key)
        continue
      }
      const matches = entry.quota
        ? (entry.dimension !== "tokens" || entry.model === target.model) && sameQuotaScope(entry.quota, quota ??= quotaScope(target, cache))
        : key === scope(target, entry.kind, cache, entry.dimension)
      if (!matches) continue
      if (publicOnly && entry.status === null) continue
      // Entries with an explicit floor can also carry a later advisory probe gate.
      // Older public entries without that separate field use `until` as their floor.
      const floor = entry.mandatoryUntil ?? (entry.status !== null ? entry.until : 0)
      if (floor > now) latest = Math.max(latest, floor)
    }
    return latest
  }

  /** A remembered scope episode still needs one real post-expiry probe. */
  hasEpisode(target: RetryTarget, kind: UpstreamFailureClass, now: number): boolean {
    return this.matchingEntries(target, kind, now).some(([, entry]) => entry.until <= now)
  }

  /** Claim the one live probe for an expired or scheduled scope episode. */
  tryClaimProbe(target: RetryTarget, kind: UpstreamFailureClass, now: number): string | undefined {
    const state = this.ownerState(target.owner, now)
    if (this.owners.get(target.owner) !== state) return undefined
    const episodeKeys = this.expiredEpisodeKeys(target, kind, now)
    const episodeKeySet = new Set(episodeKeys)
    for (const lease of state.probes.values()) {
      if (lease.expiresAt > now && this.probeScopesOverlap(lease, target, kind, episodeKeySet)) return undefined
    }
    if (state.probes.size >= MAX_PROBES_PER_OWNER) return undefined
    const id = `${++this.nextProbeId}:${now}`
    state.probes.set(id, { id, target: { ...target }, kind, claimedAt: now, expiresAt: now + PROBE_LEASE_MS, episodeKeys, succeededScopes: new Map() })
    this.probeOwners.set(id, target.owner)
    return id
  }

  releaseProbe(leaseId: string, now?: number): void {
    const owner = this.probeOwners.get(leaseId)
    if (!owner) return
    const state = this.owners.get(owner)
    if (state) this.removeProbe(state, leaseId, now)
  }

  probeHeld(target: RetryTarget, kind: UpstreamFailureClass, now: number, leaseId?: string): boolean {
    const state = this.owners.get(target.owner)
    if (!state) return false
    this.pruneProbes(state, now)
    const episodeKeySet = new Set(this.expiredEpisodeKeys(target, kind, now))
    for (const lease of state.probes.values()) {
      if (this.probeScopesOverlap(lease, target, kind, episodeKeySet) && (leaseId === undefined || lease.id === leaseId)) return true
    }
    return false
  }

  /** A successful probe clears only the scopes it could actually have tested. */
  succeeded(target: RetryTarget, dispatchedAt: number, now = dispatchedAt) {
    const state = this.owners.get(target.owner)
    if (!state) return
    const cache: ScopeCache = {}
    for (const [key, entry] of state.cooldowns) {
      if (dispatchedAt >= entry.until && key === scope(target, entry.kind, cache, entry.dimension)) {
        const coveringLease = [...state.probes.values()].find(lease => lease.kind === entry.kind
          && lease.claimedAt <= dispatchedAt && lease.expiresAt > now
          && this.probeScopesOverlap(lease, target, entry.kind, new Set([key])))
        if (coveringLease) {
          coveringLease.succeededScopes.set(key, entry)
          continue
        }
        const otherLease = [...state.probes.values()].find(lease => lease.expiresAt > now
          && this.probeScopesOverlap(lease, target, entry.kind, new Set([key])))
        if (otherLease) otherLease.succeededScopes.set(key, entry)
        else state.cooldowns.delete(key)
      }
    }
  }

  /** Return the same effective deadline used for admission, local retries and client hints. */
  defer(
    target: RetryTarget,
    kind: UpstreamFailureClass,
    status: number | null,
    until: number,
    now: number,
    dispatchedAt = now,
    opts: { dimension?: FailureDimension; forecast?: boolean } = {},
  ): number {
    if (!Number.isFinite(now) || !Number.isFinite(until)) return now
    const state = this.ownerState(target.owner, now)
    const cache: ScopeCache = {}
    const key = scope(target, kind, cache, opts.dimension)
    const quota = kind === "quota" || kind === "rate-limit" ? quotaScope(target, cache) : undefined
    const existing = state.cooldowns.get(key)
    this.releaseScopeProbes(target.owner, target, kind, dispatchedAt, new Set(this.expiredEpisodeKeys(target, kind, now)), now)

    if (opts.forecast && until > now) {
      const predictedAt = clampDeadline(until)
      if (existing && dispatchedAt < existing.since) return Math.max(existing.until, existing.mandatoryUntil ?? 0)

      let forecast = existing?.forecast
      if (!forecast || (existing && existing.until <= now && now - existing.until >= RETRY_AFTER_HISTORY_MS)) {
        forecast = undefined
      }
      if (forecast?.confirmedUntil !== undefined && forecast.confirmedUntil <= now && existing && dispatchedAt >= existing.until) {
        forecast = undefined
      }
      const remaining = Math.max(0, predictedAt - now)
      if (!forecast) {
        forecast = {
          score: 2,
          evidenceAt: now,
          firstEvidenceAt: now,
          firstForecastAt: predictedAt,
          initialRemainingMs: remaining,
          dimension: opts.dimension,
          samples: 1,
          alignedComparisons: 0,
          forecasts: [predictedAt],
          probeStep: 0,
        }
      } else if (existing && dispatchedAt <= forecast.firstEvidenceAt) {
        const gateUntil = Math.max(existing.until, existing.mandatoryUntil ?? 0)
        if (gateUntil !== existing.until) this.storeCooldown(state, key, { ...existing, until: gateUntil }, now, target)
        return gateUntil
      } else if (forecast.confirmedUntil !== undefined) {
        // A latched forecast is stable until its deadline; reads and duplicate
        // responses cannot shorten it or turn it into a polling loop.
        if (existing) return Math.max(existing.until, existing.mandatoryUntil ?? 0, forecast.confirmedUntil)
      } else {
        const elapsed = Math.max(0, now - forecast.evidenceAt)
        forecast.score *= 2 ** (-elapsed / 600_000)
        const tolerance = Math.max(2_000, Math.min(10_000, 0.002 * forecast.initialRemainingMs))
        const aligned = forecast.dimension === opts.dimension
          && Math.abs(predictedAt - forecast.firstForecastAt) <= tolerance
        if (aligned) {
          forecast.score += 3
          forecast.samples++
          forecast.alignedComparisons++
          forecast.forecasts = [...forecast.forecasts, predictedAt].slice(-3)
        } else {
          // Definite evidence supports the episode, but a shifted deadline is
          // contradictory: remove two points and begin a fresh cluster.
          forecast.score = Math.max(0, forecast.score + 2 - 2)
          forecast.firstForecastAt = predictedAt
          forecast.initialRemainingMs = remaining
          forecast.dimension = opts.dimension
          forecast.samples = 1
          forecast.alignedComparisons = 0
          forecast.forecasts = [predictedAt]
          forecast.probeStep = Math.max(2, forecast.probeStep)
        }
        forecast.score = Math.max(0, Math.min(10, forecast.score))
        forecast.evidenceAt = now
        if (forecast.score >= 6 && forecast.samples >= 3 && forecast.alignedComparisons >= 2) {
          forecast.confirmedUntil = Math.max(now, median(forecast.forecasts))
        }
      }

      let nextProbeAt: number
      if (forecast.confirmedUntil !== undefined) {
        nextProbeAt = forecast.confirmedUntil
      } else {
        const delay = Math.min(remaining, FORECAST_PROBES_MS[Math.min(forecast.probeStep, FORECAST_PROBES_MS.length - 1)]!)
        nextProbeAt = now + delay
        forecast.probeStep++
      }
      const mandatoryUntil = existing?.mandatoryUntil
      const gateUntil = Math.max(nextProbeAt, mandatoryUntil ?? 0)
      const since = existing?.since ?? now
      let step = existing?.step ?? 0
      if (existing && existing.until <= now && dispatchedAt >= existing.until && now - existing.until < RETRY_AFTER_HISTORY_MS) step++
      const advisoryStatus = mandatoryUntil !== undefined && mandatoryUntil > now ? existing?.status ?? null : null
      const entry: Cooldown = { until: gateUntil, status: advisoryStatus, kind, quota, since, step, mandatoryUntil, forecast, dimension: opts.dimension, model: opts.dimension === "tokens" ? target.model : undefined }
      this.storeCooldown(state, key, entry, now, target)
      return gateUntil
    }

    const hasHint = until > now
    if (hasHint) {
      const hardUntil = clampDeadline(until)
      // A cohort that was sent before expiry cannot start a new episode. Its
      // actual Retry-After still sets a mandatory floor on the returned time.
      if (existing && dispatchedAt < existing.until && existing.until <= now) {
        const mandatoryUntil = Math.max(existing.mandatoryUntil ?? 0, hardUntil)
        const storedUntil = Math.max(existing.until, mandatoryUntil)
        const entry: Cooldown = {
          ...existing,
          until: storedUntil,
          status: mandatoryUntil > now ? status : storedUntil === existing.until ? existing.status : status,
          quota: existing.quota ?? quota,
          mandatoryUntil,
          dimension: opts.dimension ?? existing.dimension,
          model: opts.dimension === "tokens" ? target.model : existing.model,
        }
        this.storeCooldown(state, key, entry, now, target)
        return entry.until
      }
      let since = now
      let step = 0
      if (existing && existing.until > now) {
        since = existing.since
        step = existing.step
      } else if (existing && now - existing.until < RETRY_AFTER_HISTORY_MS) {
        since = existing.since
        step = Math.min(existing.step + 1, 64)
      }
      const mandatoryUntil = Math.max(existing?.mandatoryUntil ?? 0, hardUntil)
      const gateUntil = Math.max(existing?.forecast?.confirmedUntil ?? 0, existing?.forecast && existing.forecast.confirmedUntil === undefined ? existing.until : 0, mandatoryUntil)
      const entry: Cooldown = {
        until: gateUntil,
        status: mandatoryUntil > now ? status : gateUntil === existing?.until && existing ? existing.status : status,
        kind,
        quota,
        since: existing && existing.until > now ? existing.since : since,
        step,
        mandatoryUntil,
        forecast: existing?.forecast,
        dimension: opts.dimension ?? existing?.dimension,
        model: opts.dimension === "tokens" ? target.model : existing?.model,
      }
      this.storeCooldown(state, key, entry, now, target)
      return gateUntil
    }

    const schedule = scheduleFor(kind, opts.dimension)
    if (!schedule) return existing?.until && existing.until > now ? existing.until : now
    if (existing && dispatchedAt < existing.until) return existing.until
    const freshEpisode = !existing || now - existing.until >= RETRY_AFTER_HISTORY_MS
    const step = freshEpisode ? 0 : Math.min(existing.step + 1, schedule.length - 1)
    const delay = schedule[step]!
    const gateUntil = now + delay
    const since = freshEpisode ? now : existing.since
    this.storeCooldown(state, key, { until: gateUntil, status: null, kind, quota, since, step, dimension: opts.dimension, model: opts.dimension === "tokens" ? target.model : undefined }, now, target)
    return gateUntil
  }

  private pruneExpired(state: OwnerState, now: number, target: RetryTarget) {
    for (const [key, candidate] of state.cooldowns) {
      if (candidate.until <= now && !this.entryLeased(state, key, candidate, now, target)) state.cooldowns.delete(key)
    }
  }

  private storeCooldown(state: OwnerState, key: string, entry: Cooldown, now: number, target: RetryTarget) {
    if (!state.cooldowns.has(key) && state.cooldowns.size >= MAX_COOLDOWNS_PER_OWNER) {
      this.pruneExpired(state, now, target)
      if (state.cooldowns.size >= MAX_COOLDOWNS_PER_OWNER) {
        let victimKey: string | undefined
        let victimUntil = Number.POSITIVE_INFINITY
        for (const [candidateKey, candidate] of state.cooldowns) {
          const leased = this.entryLeased(state, candidateKey, candidate, now, target)
          if (leased) continue
          if (candidate.until < victimUntil) {
            victimUntil = candidate.until
            victimKey = candidateKey
          }
        }
        if (victimKey === undefined || entry.until <= victimUntil) return
        state.cooldowns.delete(victimKey)
      }
    }
    state.cooldowns.set(key, entry)
  }

  canRetry(owner: string, now: number): boolean {
    const state = this.owners.get(owner)
    return !state || state.tokens > 0 || now - state.lastRefillAt >= TOKEN_REFILL_MS
  }

  dispatched(owner: string, additional: boolean, now: number): void {
    const state = this.ownerState(owner, now)
    applyRefill(state, now)
    if (additional) {
      if (state.tokens > 0) state.tokens--
      return
    }
    state.fresh++
    if (state.fresh < FRESH_DISPATCHES_PER_TOKEN) return
    const restored = Math.floor(state.fresh / FRESH_DISPATCHES_PER_TOKEN)
    state.fresh %= FRESH_DISPATCHES_PER_TOKEN
    if (state.tokens >= RETRY_BURST) return
    state.tokens = Math.min(RETRY_BURST, state.tokens + restored)
    if (state.tokens >= RETRY_BURST) state.lastRefillAt = now
  }
}

export const retryTraffic = new RetryTraffic()
