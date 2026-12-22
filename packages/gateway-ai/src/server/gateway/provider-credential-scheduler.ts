import { setTimeout } from "node:timers"
import type { ProviderApiKey } from "../../contracts/domain"

const RPM_WINDOW_MS = 60_000
const SESSION_AFFINITY_TTL_MS = 15 * 60_000
const MAX_SESSION_AFFINITIES = 4_096
const sessionScopeHashPattern = /^[0-9a-f]{64}$/

type CredentialState = {
  requestTimes: number[]
  activeRequests: number
}

type SessionAffinity = {
  credentialKey: string
  lastUsedAt: number
}

export interface ProviderCredentialAdmissionInput {
  /** Provider owner, not the recipient workspace for shared models. */
  ownerWorkspaceId: string
  providerId: string
  credentials: readonly ProviderApiKey[]
  /** The caller-scoped SHA-256 from sessionPromptCacheScope; routing hint only, never authorization. */
  sessionScopeHash?: string
  /** Transport retries omit credentials that have already been attempted. */
  excludedCredentialIds?: Iterable<string>
  /** Stateful continuations must not silently move to another credential. */
  requiredCredentialId?: string
}

export type ProviderCredentialAdmissionFailureReason =
  | "no_eligible_credentials"
  | "required_credential_unavailable"
  | "rpm_limit"
  | "concurrency_limit"
  | "mixed_limits"

export type ProviderCredentialAdmission =
  | {
      ok: true
      credential: ProviderApiKey
      /** Mark the attempt before awaiting the outbound request. */
      markDispatched: () => void
      /** Refunds this admission only when no outbound dispatch has begun. */
      cancelBeforeDispatch: () => void
      /** Releases concurrency; RPM remains charged after dispatch. */
      release: () => void
    }
  | {
      ok: false
      reason: ProviderCredentialAdmissionFailureReason
      /** Earliest known RPM slot expiry, measured from the scheduler clock. */
      retryAfterMs?: number
    }

export interface ProviderCredentialScheduler {
  /** Snapshot capacity without charging or changing scheduler state. */
  isAdmissible(input: { ownerWorkspaceId: string; providerId: string; credential: ProviderApiKey }): boolean
  /** Synchronously selects and acquires one eligible credential, or explains why none fit. */
  acquire(input: ProviderCredentialAdmissionInput): ProviderCredentialAdmission
}

function poolKey(ownerWorkspaceId: string, providerId: string, credentialId: string) {
  return JSON.stringify([ownerWorkspaceId, providerId, credentialId])
}

function affinityKey(ownerWorkspaceId: string, providerId: string, sessionScopeHash: string) {
  return JSON.stringify([ownerWorkspaceId, providerId, sessionScopeHash])
}

function positiveLimit(value: number | undefined) {
  return Number.isSafeInteger(value) && value! > 0 ? value : undefined
}

function compareSavedOrder(left: ProviderApiKey, right: ProviderApiKey) {
  return (right.priority ?? 0) - (left.priority ?? 0)
    || left.createdAt.localeCompare(right.createdAt)
    || left.id.localeCompare(right.id)
}

function eligible(credential: ProviderApiKey) {
  return credential.enabled && credential.credentialKind !== "codex-oauth" && credential.key.trim().length > 0
}

function pruneRequests(state: CredentialState, now: number) {
  const cutoff = now - RPM_WINDOW_MS
  let expired = 0
  while (expired < state.requestTimes.length && state.requestTimes[expired]! <= cutoff) expired++
  if (expired) state.requestTimes.splice(0, expired)
}

/**
 * Credential accounting is process-local: RPM history starts empty after a
 * process restart. The window and affinity bounds are fixed owner defaults.
 */
export function createProviderCredentialScheduler(options: { now?: () => number } = {}): ProviderCredentialScheduler {
  const clock = options.now ?? (() => performance.now())
  const schedulesIdleCleanup = options.now === undefined
  const credentials = new Map<string, CredentialState>()
  const bindingCounts = new Map<string, number>()
  const affinities = new Map<string, SessionAffinity>()
  let lastNow = Number.NEGATIVE_INFINITY
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined

  function currentTime() {
    const observed = clock()
    if (!Number.isFinite(observed)) throw new RangeError("Provider scheduler clock must return a finite number.")
    // Keep internal timestamps monotonic even if a faulty injected clock moves backwards.
    lastNow = Math.max(lastNow, observed)
    return lastNow
  }

  function removeAffinity(key: string) {
    const binding = affinities.get(key)
    if (!binding) return
    affinities.delete(key)
    const remaining = bindingCounts.get(binding.credentialKey)! - 1
    if (remaining) bindingCounts.set(binding.credentialKey, remaining)
    else bindingCounts.delete(binding.credentialKey)
  }

  function pruneAffinities(now: number) {
    // Refresh moves a binding to the end, so only a prefix can have expired.
    for (const [key, affinity] of affinities) {
      if (affinity.lastUsedAt > now - SESSION_AFFINITY_TTL_MS) break
      removeAffinity(key)
    }
  }

  // Admission checks exact expiry locally. Sweep untouched pools off the request path.
  function scheduleIdleCleanup() {
    if (!schedulesIdleCleanup || cleanupTimer) return
    cleanupTimer = setTimeout(() => {
      cleanupTimer = undefined
      const now = currentTime()
      for (const [key, state] of credentials) {
        pruneRequests(state, now)
        if (!state.activeRequests && !state.requestTimes.length) credentials.delete(key)
      }
      pruneAffinities(now)
      if (credentials.size || affinities.size) scheduleIdleCleanup()
    }, RPM_WINDOW_MS)
    cleanupTimer.unref()
  }

  function setAffinity(key: string, credentialKey: string, now: number) {
    removeAffinity(key)
    affinities.set(key, { credentialKey, lastUsedAt: now })
    bindingCounts.set(credentialKey, (bindingCounts.get(credentialKey) ?? 0) + 1)
    while (affinities.size > MAX_SESSION_AFFINITIES) {
      const oldest = affinities.keys().next().value
      if (oldest === undefined) break
      removeAffinity(oldest)
    }
  }

  function isAdmissible(input: { ownerWorkspaceId: string; providerId: string; credential: ProviderApiKey }) {
    const { credential } = input
    if (!eligible(credential)) return false
    const observed = clock()
    if (!Number.isFinite(observed)) throw new RangeError("Provider scheduler clock must return a finite number.")
    const now = Math.max(lastNow, observed)
    const state = credentials.get(poolKey(input.ownerWorkspaceId, input.providerId, credential.id))
    const rpmLimit = positiveLimit(credential.rpmLimit)
    const concurrencyLimit = positiveLimit(credential.maxConcurrency)
    if (!state) return true
    if (concurrencyLimit !== undefined && state.activeRequests >= concurrencyLimit) return false
    // Sorted timestamps: only the limit-th newest request can decide saturation.
    return rpmLimit === undefined || state.requestTimes.length < rpmLimit
      || state.requestTimes[state.requestTimes.length - rpmLimit]! <= now - RPM_WINDOW_MS
  }

  function acquire(input: ProviderCredentialAdmissionInput): ProviderCredentialAdmission {
    if (input.sessionScopeHash !== undefined && !sessionScopeHashPattern.test(input.sessionScopeHash)) {
      throw new TypeError("Session affinity requires a caller-scoped SHA-256 session hash.")
    }
    const now = currentTime()
    if (input.sessionScopeHash !== undefined) pruneAffinities(now)
    const excluded = input.excludedCredentialIds instanceof Set ? input.excludedCredentialIds : new Set(input.excludedCredentialIds)

    const currentAffinityKey = input.sessionScopeHash === undefined
      ? undefined
      : affinityKey(input.ownerWorkspaceId, input.providerId, input.sessionScopeHash)
    const existingAffinity = currentAffinityKey ? affinities.get(currentAffinityKey) : undefined
    let selected: {
      credential: ProviderApiKey
      key: string
      state: CredentialState | undefined
      activeRequests: number
      utilization: number
      activeBindings: number
    } | undefined
    let blockedByRpm = false
    let blockedByConcurrency = false
    let earliestRpmExpiry = Number.POSITIVE_INFINITY

    for (const credential of input.credentials) {
      if (input.requiredCredentialId !== undefined && credential.id !== input.requiredCredentialId) continue
      if (excluded.has(credential.id) || !eligible(credential)) continue
      const key = poolKey(input.ownerWorkspaceId, input.providerId, credential.id)
      const state = credentials.get(key)
      if (state) pruneRequests(state, now)
      const requestCount = state?.requestTimes.length ?? 0
      const rpmLimit = positiveLimit(credential.rpmLimit)
      const concurrencyLimit = positiveLimit(credential.maxConcurrency)
      const rpmBlocked = rpmLimit !== undefined && requestCount >= rpmLimit
      const concurrencyBlocked = concurrencyLimit !== undefined && (state?.activeRequests ?? 0) >= concurrencyLimit
      if (rpmBlocked || concurrencyBlocked) {
        blockedByRpm ||= rpmBlocked
        blockedByConcurrency ||= concurrencyBlocked
        if (rpmBlocked && state?.requestTimes.length && rpmLimit !== undefined) {
          // Keep enough attempts in the window to remain at the limit. The
          // request at count-limit is the first expiry that makes this key
          // eligible again; older expiries alone do not free a slot.
          const firstEligibleExpiryIndex = requestCount - rpmLimit
          earliestRpmExpiry = Math.min(
            earliestRpmExpiry,
            state.requestTimes[firstEligibleExpiryIndex]! + RPM_WINDOW_MS,
          )
        }
        continue
      }
      const candidate = {
        credential,
        key,
        state,
        activeRequests: state?.activeRequests ?? 0,
        // No configured RPM limit means unlimited headroom (zero utilization).
        utilization: rpmLimit === undefined ? 0 : requestCount / rpmLimit,
        activeBindings: currentAffinityKey ? bindingCounts.get(key) ?? 0 : 0,
      }
      if (existingAffinity?.credentialKey === key || input.requiredCredentialId !== undefined) {
        selected = candidate
        break
      }
      if (!selected || (candidate.activeBindings - selected.activeBindings
        || candidate.activeRequests - selected.activeRequests
        || candidate.utilization - selected.utilization
        || compareSavedOrder(credential, selected.credential)) < 0) selected = candidate
    }

    if (!selected) {
      if (!blockedByRpm && !blockedByConcurrency) {
        return { ok: false, reason: input.requiredCredentialId === undefined ? "no_eligible_credentials" : "required_credential_unavailable" }
      }
      const reason = blockedByRpm && blockedByConcurrency
        ? "mixed_limits"
        : blockedByRpm ? "rpm_limit" : "concurrency_limit"
      return {
        ok: false,
        reason,
        ...(Number.isFinite(earliestRpmExpiry) ? { retryAfterMs: Math.max(0, earliestRpmExpiry - now) } : {}),
      }
    }

    const state = selected.state ?? { requestTimes: [], activeRequests: 0 }
    if (!selected.state) credentials.set(selected.key, state)
    // One attempt is charged at admission and is never refunded by release.
    state.requestTimes.push(now)
    state.activeRequests++
    scheduleIdleCleanup()

    // Transport marks dispatch synchronously. A cancelled reservation must not
    // create, refresh, or redirect a session that never reached this provider.
    const selectedKey = selected.key
    function markDispatched() {
      if (released || dispatched) return
      dispatched = true
      if (currentAffinityKey) setAffinity(currentAffinityKey, selectedKey, currentTime())
    }

    let released = false
    let dispatched = false
    const finish = (refund: boolean) => {
      if (released) return
      // A release-only caller must not overwrite a newer dispatch for this session.
      if (!refund && !dispatched && currentAffinityKey && affinities.get(currentAffinityKey) === existingAffinity) markDispatched()
      released = true
      if (state.activeRequests > 0) state.activeRequests--
      if (refund && !dispatched) {
        const requestIndex = state.requestTimes.lastIndexOf(now)
        if (requestIndex >= 0) state.requestTimes.splice(requestIndex, 1)
      }
      if (!state.activeRequests && !state.requestTimes.length) credentials.delete(selectedKey)
    }
    return {
      ok: true,
      credential: selected.credential,
      markDispatched,
      cancelBeforeDispatch: () => finish(true),
      release: () => finish(false),
    }
  }

  return { acquire, isAdmissible }
}

/** Shared by gateway transports. Restarting the process resets only this local RPM history. */
export const providerCredentialScheduler = createProviderCredentialScheduler()
