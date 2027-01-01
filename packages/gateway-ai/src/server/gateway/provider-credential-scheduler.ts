import { setTimeout } from "node:timers"
import type { ProviderApiKey } from "../../contracts/domain"

const RPM_WINDOW_MS = 60_000
const SESSION_AFFINITY_TTL_MS = 15 * 60_000
const MAX_SESSION_AFFINITIES = 4_096
const sessionScopeHashPattern = /^[0-9a-f]{64}$/

type CredentialState = {
  requestTimes: number[]
  requestStart: number
  tokenCharges: Array<{ at: number; tokens: number }>
  tokenStart: number
  activeBindings: number
  activeRequests: number
}

type SessionAffinity = {
  state: CredentialState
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
  /** Estimated tokens for this attempt; charged against tokensPerMinute when positive. */
  estimatedTokens?: number
}

export type ProviderCredentialAdmissionFailureReason =
  | "no_eligible_credentials"
  | "required_credential_unavailable"
  | "rpm_limit"
  | "tpm_limit"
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
      /** Releases concurrency; RPM/TPM remain charged after dispatch. */
      release: () => void
    }
  | {
      ok: false
      reason: ProviderCredentialAdmissionFailureReason
      /** Earliest known rolling-window slot expiry (RPM or TPM), measured from the scheduler clock. */
      retryAfterMs?: number
    }

export interface ProviderCredentialScheduler {
  /** Snapshot capacity without charging or changing scheduler state. */
  isAdmissible(input: { ownerWorkspaceId: string; providerId: string; credential: ProviderApiKey }, estimatedTokens?: number): boolean
  /** Synchronously selects and acquires one eligible credential, or explains why none fit. */
  acquire(input: ProviderCredentialAdmissionInput): ProviderCredentialAdmission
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
  const times = state.requestTimes
  let start = state.requestStart
  while (start < times.length && times[start]! <= cutoff) start++
  // Amortize prefix removal instead of shifting the entire window per expiry.
  if (start && start * 2 >= times.length) {
    state.requestTimes = times.slice(start)
    start = 0
  }
  state.requestStart = start
}

function normalizedEstimatedTokens(value: number | undefined) {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0
}

function pruneTokenCharges(state: CredentialState, now: number) {
  const cutoff = now - RPM_WINDOW_MS
  const charges = state.tokenCharges
  let start = state.tokenStart
  while (start < charges.length && charges[start]!.at <= cutoff) start++
  if (start && start * 2 >= charges.length) {
    state.tokenCharges = charges.slice(start)
    start = 0
  }
  state.tokenStart = start
}

function windowTokenTotal(state: CredentialState) {
  let total = 0
  for (let index = state.tokenStart; index < state.tokenCharges.length; index++) total += state.tokenCharges[index]!.tokens
  return total
}

/**
 * Credential accounting is process-local: RPM history starts empty after a
 * process restart. The window and affinity bounds are fixed owner defaults.
 */
export function createProviderCredentialScheduler(options: { now?: () => number } = {}): ProviderCredentialScheduler {
  const clock = options.now ?? (() => performance.now())
  const schedulesIdleCleanup = options.now === undefined
  // Resolve the owner/provider once per admission, not once per candidate.
  const owners = new Map<string, Map<string, Map<string, CredentialState>>>()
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
    binding.state.activeBindings--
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
      pruneAffinities(now)
      for (const [ownerId, providers] of owners) {
        for (const [providerId, pool] of providers) {
          for (const [id, state] of pool) {
            pruneRequests(state, now)
            pruneTokenCharges(state, now)
            if (!state.activeBindings && !state.activeRequests && !state.requestTimes.length && !state.tokenCharges.length) pool.delete(id)
          }
          if (!pool.size) providers.delete(providerId)
        }
        if (!providers.size) owners.delete(ownerId)
      }
      if (owners.size) scheduleIdleCleanup()
    }, RPM_WINDOW_MS)
    cleanupTimer.unref()
  }

  function setAffinity(key: string, state: CredentialState, now: number) {
    removeAffinity(key)
    affinities.set(key, { state, lastUsedAt: now })
    state.activeBindings++
    while (affinities.size > MAX_SESSION_AFFINITIES) {
      const oldest = affinities.keys().next().value
      if (oldest === undefined) break
      removeAffinity(oldest)
    }
  }

  function isAdmissible(input: { ownerWorkspaceId: string; providerId: string; credential: ProviderApiKey }, estimatedTokensInput?: number) {
    const { credential } = input
    if (!eligible(credential)) return false
    const observed = clock()
    if (!Number.isFinite(observed)) throw new RangeError("Provider scheduler clock must return a finite number.")
    const now = Math.max(lastNow, observed)
    const state = owners.get(input.ownerWorkspaceId)?.get(input.providerId)?.get(credential.id)
    const rpmLimit = positiveLimit(credential.rpmLimit)
    const tokensPerMinute = positiveLimit(credential.tokensPerMinute)
    const concurrencyLimit = positiveLimit(credential.maxConcurrency)
    if (concurrencyLimit !== undefined && (state?.activeRequests ?? 0) >= concurrencyLimit) return false
    // Sorted timestamps: only the limit-th newest request can decide saturation.
    const rpmAdmissible = !state || rpmLimit === undefined || state.requestTimes.length - state.requestStart < rpmLimit
      || state.requestTimes[state.requestTimes.length - rpmLimit]! <= now - RPM_WINDOW_MS
    if (!rpmAdmissible) return false
    const estimatedTokens = normalizedEstimatedTokens(estimatedTokensInput)
    if (tokensPerMinute === undefined || estimatedTokens === 0) return true
    const cutoff = now - RPM_WINDOW_MS
    let charged = 0
    if (state) {
      for (let index = state.tokenStart; index < state.tokenCharges.length; index++) {
        const charge = state.tokenCharges[index]!
        if (charge.at > cutoff) charged += charge.tokens
      }
    }
    return charged + estimatedTokens <= tokensPerMinute
  }

  function acquire(input: ProviderCredentialAdmissionInput): ProviderCredentialAdmission {
    if (input.sessionScopeHash !== undefined && !sessionScopeHashPattern.test(input.sessionScopeHash)) {
      throw new TypeError("Session affinity requires a caller-scoped SHA-256 session hash.")
    }
    const now = currentTime()
    const estimatedTokens = normalizedEstimatedTokens(input.estimatedTokens)
    if (input.sessionScopeHash !== undefined) pruneAffinities(now)
    const { ownerWorkspaceId, providerId, excludedCredentialIds } = input
    const excluded = excludedCredentialIds === undefined || excludedCredentialIds instanceof Set
      ? excludedCredentialIds : new Set(excludedCredentialIds)
    let providers = owners.get(ownerWorkspaceId)
    let pool = providers?.get(providerId)

    const currentAffinityKey = input.sessionScopeHash === undefined
      ? undefined
      : affinityKey(input.ownerWorkspaceId, input.providerId, input.sessionScopeHash)
    const existingAffinity = currentAffinityKey ? affinities.get(currentAffinityKey) : undefined
    let selected: {
      credential: ProviderApiKey
      state: CredentialState | undefined
      activeRequests: number
      utilization: number
      activeBindings: number
    } | undefined
    let blockedByRpm = false
    let blockedByConcurrency = false
    let blockedByTpm = false
    let earliestCredentialWake = Number.POSITIVE_INFINITY

    for (const credential of input.credentials) {
      if (input.requiredCredentialId !== undefined && credential.id !== input.requiredCredentialId) continue
      if (excluded?.has(credential.id) || !eligible(credential)) continue
      const state = pool?.get(credential.id)
      if (state) {
        pruneRequests(state, now)
        pruneTokenCharges(state, now)
      }
      const requestCount = state ? state.requestTimes.length - state.requestStart : 0
      const tokenTotal = state ? windowTokenTotal(state) : 0
      const rpmLimit = positiveLimit(credential.rpmLimit)
      const tokensPerMinute = positiveLimit(credential.tokensPerMinute)
      const concurrencyLimit = positiveLimit(credential.maxConcurrency)
      const rpmBlocked = rpmLimit !== undefined && requestCount >= rpmLimit
      const concurrencyBlocked = concurrencyLimit !== undefined && (state?.activeRequests ?? 0) >= concurrencyLimit
      const tpmBlocked = tokensPerMinute !== undefined && estimatedTokens > 0 && tokenTotal + estimatedTokens > tokensPerMinute
      if (rpmBlocked || concurrencyBlocked || tpmBlocked) {
        blockedByRpm ||= rpmBlocked
        blockedByConcurrency ||= concurrencyBlocked
        blockedByTpm ||= tpmBlocked
        let credentialWake = Number.NEGATIVE_INFINITY
        if (rpmBlocked && state?.requestTimes.length && rpmLimit !== undefined) {
          // Keep enough attempts in the window to remain at the limit. The
          // request at count-limit is the first expiry that makes this key
          // eligible again; older expiries alone do not free a slot.
          const firstEligibleExpiryIndex = state.requestTimes.length - rpmLimit
          credentialWake = Math.max(credentialWake, state.requestTimes[firstEligibleExpiryIndex]! + RPM_WINDOW_MS)
        }
        if (rpmBlocked && (!state?.requestTimes.length || rpmLimit === undefined)) credentialWake = Number.POSITIVE_INFINITY
        if (tpmBlocked) {
          // TPM needs enough old charges to expire; an over-limit single
          // estimate has no wake until the request changes.
          let tpmWake = Number.POSITIVE_INFINITY
          if (state && tokensPerMinute !== undefined && estimatedTokens <= tokensPerMinute) {
            const needed = tokenTotal + estimatedTokens - tokensPerMinute
            let expiring = 0
            for (let index = state.tokenStart; index < state.tokenCharges.length; index++) {
              expiring += state.tokenCharges[index]!.tokens
              if (expiring >= needed) {
                tpmWake = state.tokenCharges[index]!.at + RPM_WINDOW_MS
                break
              }
            }
          }
          credentialWake = Math.max(credentialWake, tpmWake)
        }
        if (concurrencyBlocked) credentialWake = Number.POSITIVE_INFINITY
        if (Number.isFinite(credentialWake)) earliestCredentialWake = Math.min(earliestCredentialWake, credentialWake)
        continue
      }
      const candidate = {
        credential,
        state,
        activeRequests: state?.activeRequests ?? 0,
        // No configured RPM limit means unlimited headroom (zero utilization).
        utilization: rpmLimit === undefined ? 0 : requestCount / rpmLimit,
        activeBindings: currentAffinityKey ? state?.activeBindings ?? 0 : 0,
      }
      if ((existingAffinity && existingAffinity.state === state) || input.requiredCredentialId !== undefined) {
        selected = candidate
        break
      }
      if (!selected || (candidate.activeBindings - selected.activeBindings
        || candidate.activeRequests - selected.activeRequests
        || candidate.utilization - selected.utilization
        || compareSavedOrder(credential, selected.credential)) < 0) selected = candidate
    }

    if (!selected) {
      if (!blockedByRpm && !blockedByConcurrency && !blockedByTpm) {
        return { ok: false, reason: input.requiredCredentialId === undefined ? "no_eligible_credentials" : "required_credential_unavailable" }
      }
      const blockedByWindow = blockedByRpm || blockedByTpm
      const reason = blockedByWindow && blockedByConcurrency
        ? "mixed_limits"
        : blockedByRpm && blockedByTpm ? "mixed_limits"
          : blockedByTpm ? "tpm_limit"
            : blockedByRpm ? "rpm_limit" : "concurrency_limit"
      return {
        ok: false,
        reason,
        ...(Number.isFinite(earliestCredentialWake) ? { retryAfterMs: Math.max(0, earliestCredentialWake - now) } : {}),
      }
    }

    const id = selected.credential.id
    const state: CredentialState = selected.state ?? { requestTimes: [], requestStart: 0, tokenCharges: [], tokenStart: 0, activeRequests: 0, activeBindings: 0 }
    if (!providers) {
      providers = new Map()
      owners.set(ownerWorkspaceId, providers)
    }
    if (!pool) {
      pool = new Map()
      providers.set(providerId, pool)
    }
    if (!selected.state) pool.set(id, state)
    // One attempt is charged at admission and is never refunded by release.
    state.requestTimes.push(now)
    const tokenCharge = estimatedTokens > 0 ? { at: now, tokens: estimatedTokens } : undefined
    if (tokenCharge) state.tokenCharges.push(tokenCharge)
    state.activeRequests++
    scheduleIdleCleanup()

    // Transport marks dispatch synchronously. A cancelled reservation must not
    // create, refresh, or redirect a session that never reached this provider.
    function markDispatched() {
      if (released || dispatched) return
      dispatched = true
      if (currentAffinityKey) setAffinity(currentAffinityKey, state, currentTime())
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
        if (requestIndex >= state.requestStart) state.requestTimes.splice(requestIndex, 1)
        if (tokenCharge) {
          const tokenIndex = state.tokenCharges.lastIndexOf(tokenCharge)
          if (tokenIndex >= state.tokenStart) state.tokenCharges.splice(tokenIndex, 1)
        }
      }
      if (!state.activeBindings && !state.activeRequests && state.requestTimes.length === state.requestStart && state.tokenCharges.length === state.tokenStart) {
        pool.delete(id)
        if (!pool.size) providers.delete(providerId)
        if (!providers.size) owners.delete(ownerWorkspaceId)
      }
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

/** Shared by gateway transports. Restarting the process resets only this local RPM/TPM history. */
export const providerCredentialScheduler = createProviderCredentialScheduler()
