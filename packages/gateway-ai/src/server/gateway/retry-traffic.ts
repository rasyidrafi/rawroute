import { createHash } from "node:crypto"
import type { UpstreamFailureClass } from "./retry-failure"

const MAX_OWNERS = 1_024
const MAX_COOLDOWNS_PER_OWNER = 256
const RETRY_BURST = 10
const FRESH_DISPATCHES_PER_TOKEN = 10
const TOKEN_REFILL_MS = 10_000
const RETRY_AFTER_CAPS_MS = [30_000, 60_000] as const
const RETRY_AFTER_HISTORY_MS = 5 * 60_000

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
export type RetryCooldown = { until: number; status: number | null }
type Cooldown = RetryCooldown & { kind: UpstreamFailureClass; quota?: QuotaScope; since: number; step: number }
type OwnerState = { cooldowns: Map<string, Cooldown>; tokens: number; lastRefillAt: number; fresh: number }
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

function scope(target: RetryTarget, kind: UpstreamFailureClass, cache: ScopeCache): string {
  switch (kind) {
    case "credential":
      // Aliases and duplicate credential rows can authorize the same upstream request.
      if (target.keyFingerprint) return JSON.stringify([target.owner, kind, endpointScope(target), target.keyFingerprint])
      return JSON.stringify([target.owner, kind, target.provider, cache.credential ??= fingerprint(target.credential)])
    case "model":
      return JSON.stringify([target.owner, kind, target.provider, target.model])
    case "quota":
    case "rate-limit": {
      const identity = quotaScope(target, cache)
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

/** Stable scope for both request-local blocking and cross-request cooldowns. */
export function retryScope(target: RetryTarget, kind: UpstreamFailureClass): string {
  return scope(target, kind, {})
}

/** Whether two targets can share a retry scope at the same time. */
export function sameRetryScope(left: RetryTarget, right: RetryTarget, kind: UpstreamFailureClass): boolean {
  if (kind !== "quota" && kind !== "rate-limit") return retryScope(left, kind) === retryScope(right, kind)
  return left.owner === right.owner && sameQuotaScope(quotaScope(left, {}), quotaScope(right, {}))
}

function pruneExpired(state: OwnerState, now: number) {
  for (const [key, entry] of state.cooldowns) if (entry.until <= now) state.cooldowns.delete(key)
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

  private ownerState(owner: string, now: number) {
    let state = this.owners.get(owner)
    if (state) {
      this.owners.delete(owner)
      this.owners.set(owner, state)
      return state
    }
    state = { cooldowns: new Map(), tokens: RETRY_BURST, lastRefillAt: now, fresh: 0 }
    this.owners.set(owner, state)
    while (this.owners.size > MAX_OWNERS) {
      const oldest = this.owners.keys().next().value
      if (oldest === undefined) break
      this.owners.delete(oldest)
    }
    return state
  }

  cooldown(target: RetryTarget, now: number): RetryCooldown | undefined {
    const state = this.owners.get(target.owner)
    if (!state || !state.cooldowns.size) return undefined
    let longest: Cooldown | undefined
    const cache: ScopeCache = {}
    const keys: Partial<Record<UpstreamFailureClass, string>> = {}
    let quota: QuotaScope | undefined
    for (const [key, entry] of state.cooldowns) {
      if (entry.until <= now) {
        // Keep the last step briefly so a new rejection after expiry can confirm it.
        if (now - entry.until >= RETRY_AFTER_HISTORY_MS) state.cooldowns.delete(key)
        continue
      }
      const matches = entry.quota
        ? sameQuotaScope(entry.quota, quota ??= quotaScope(target, cache))
        : key === (keys[entry.kind] ??= scope(target, entry.kind, cache))
      if (matches && (!longest || entry.until > longest.until)) longest = entry
    }
    return longest && { until: longest.until, status: longest.status }
  }

  /** A successful probe clears only the scopes it could actually have tested. */
  succeeded(target: RetryTarget, dispatchedAt: number) {
    const state = this.owners.get(target.owner)
    if (!state?.cooldowns.size) return
    const cache: ScopeCache = {}
    const keys: Partial<Record<UpstreamFailureClass, string>> = {}
    for (const [key, entry] of state.cooldowns) {
      if (dispatchedAt >= entry.until && key === (keys[entry.kind] ??= scope(target, entry.kind, cache))) {
        state.cooldowns.delete(key)
      }
    }
  }

  /** Return the same effective deadline used for admission, local retries and client hints. */
  defer(target: RetryTarget, kind: UpstreamFailureClass, status: number | null, until: number, now: number, dispatchedAt = now): number {
    if (!Number.isFinite(until) || !Number.isFinite(now) || until <= now) return now
    const state = this.ownerState(target.owner, now)
    const cache: ScopeCache = {}
    const key = scope(target, kind, cache)
    const quota = kind === "quota" || kind === "rate-limit" ? quotaScope(target, cache) : undefined
    const existing = state.cooldowns.get(key)
    // Parallel failures share one window. A late response from before its expiry
    // cannot restart it or count as a second rejection.
    if (existing && dispatchedAt < existing.until && existing.until <= now) {
      return Math.min(until, now + RETRY_AFTER_CAPS_MS[0])
    }
    let since = now
    let step = 0
    if (existing && existing.until > now) {
      since = existing.since
      step = existing.step
    } else if (existing && now - existing.until < RETRY_AFTER_HISTORY_MS) {
      step = Math.min(existing.step + 1, RETRY_AFTER_CAPS_MS.length)
    }
    until = Math.min(until, since + (RETRY_AFTER_CAPS_MS[step] ?? Infinity))
    if (existing && until <= existing.until) return existing.until
    if (!existing && state.cooldowns.size >= MAX_COOLDOWNS_PER_OWNER) {
      pruneExpired(state, now)
      if (state.cooldowns.size >= MAX_COOLDOWNS_PER_OWNER) {
        let victimKey: string | undefined
        let victimUntil = Number.POSITIVE_INFINITY
        for (const [candidateKey, candidate] of state.cooldowns) {
          if (candidate.until < victimUntil) {
            victimUntil = candidate.until
            victimKey = candidateKey
          }
        }
        if (victimKey === undefined || until <= victimUntil) return until
        state.cooldowns.delete(victimKey)
      }
    }
    state.cooldowns.set(key, { until, status, kind, quota, since, step })
    return until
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
