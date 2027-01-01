import { classifyUpstreamFailure, retryAfterMs, routingUnavailable, type FailureDimension, type UpstreamFailureClass } from "./retry-failure"
import { retryClock, retryTraffic, sameRetryScope, type RetryCooldown, type RetryTarget, type RetryTraffic } from "./retry-traffic"

export { classifyUpstreamFailure, type UpstreamFailureClass } from "./retry-failure"

const MAX_DISPATCHES = 3
const MAX_PER_TARGET = 2
const WAIT_BUDGET_MS = 5_000
const RETRY_WINDOW_MS = 300_000
const CONCURRENCY_POLL_MS = [250, 500, 1_000] as const

type Attempt = { count: number; round: number; dispatchedAt: number; readyAt: number; ignoreCooldownUntil?: number }
type Rejection = { key: string; target: RetryTarget; kind: UpstreamFailureClass; dimension?: FailureDimension }
const FAILURE_KINDS: UpstreamFailureClass[] = ["quota", "credential", "model", "cooldown", "rate-limit", "retryable", "non-retryable"]

export type GatewayRetryOptions = {
  inputTokens?: number
  now?: () => number
  random?: () => number
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>
  traffic?: RetryTraffic
}

function pause(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve() }, milliseconds)
    const abort = () => { clearTimeout(timer); reject(signal.reason) }
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) abort()
  })
}

/** One inference request, including all its credentials, combo members and admission waits. */
export class GatewayRetry {
  private readonly now: () => number
  private readonly random: () => number
  private readonly wait: typeof pause
  private readonly traffic: RetryTraffic
  private readonly deadline: number
  private readonly targets = new Map<string, RetryTarget>()
  private readonly attempts = new Map<string, Attempt>()
  private readonly probeClaims = new Map<string, Map<UpstreamFailureClass, { id: string; expiresAt: number }>>()
  private readonly rejections: Rejection[] = []
  private readonly blocked = new Set<string>()
  private readonly admissionBlocked = new Set<string>()
  private remaining = WAIT_BUDGET_MS
  private dispatches = 0
  private owner?: string
  private cursor?: string
  private pinned?: string
  private pinnedMember?: number
  private lastFailure?: Response
  private cooldown?: RetryCooldown
  private rpmWakeAt?: number
  private rpmWakeUsed = false
  private concurrencyPolls = 0
  private concurrencyBlocked = false
  private reason = "no_retryable_targets"
  round = 0
  reserveFallback = false
  terminal = false

  constructor(options: GatewayRetryOptions = {}) {
    this.now = options.now ?? retryClock
    this.random = options.random ?? Math.random
    this.wait = options.wait ?? pause
    this.traffic = options.traffic ?? retryTraffic
    // Bound starting additional attempts. Never interrupt a generation or an open stream.
    this.deadline = this.now() + RETRY_WINDOW_MS
  }

  get count() { return this.dispatches }
  get stopped() { return this.terminal || this.exhausted }
  get exhausted() {
    return this.count >= MAX_DISPATCHES || this.remaining < 0 || (this.owner !== undefined
      && (this.now() >= this.deadline || !this.traffic.canRetry(this.owner, this.now())))
  }
  stopReason() {
    if (this.terminal) return "non_retryable_failure"
    if (this.count >= MAX_DISPATCHES) return "dispatch_limit"
    if (this.remaining < 0 || this.now() >= this.deadline) return "deadline"
    if (this.owner !== undefined && !this.traffic.canRetry(this.owner, this.now())) return "retry_budget"
    return this.reason
  }
  rememberFailure(response: Response) { this.lastFailure = response }
  previousFailure() { return this.lastFailure?.clone() }
  setInputTokens(inputTokens: number) { void inputTokens }

  key(owner: string, provider: string, model: string, credential: string, scope: Pick<RetryTarget, "accountId" | "endpoint" | "keyFingerprint"> = {}) {
    const key = JSON.stringify([owner, provider, model, credential])
    this.targets.set(key, { owner, provider, model, credential, ...scope })
    return key
  }

  private target(key: string): RetryTarget {
    const target = this.targets.get(key)
    if (!target) throw new Error("Unregistered gateway retry target.")
    return target
  }

  /** A cooling scope can be shared with another caller. Never cache its error body. */
  cooldownFailure() {
    if (!this.cooldown) return
    const { status } = this.cooldown
    if (status === null) return routingUnavailable()
    const mandatoryUntil = this.cooldown.mandatoryUntil ?? this.cooldown.until
    const seconds = Math.ceil((mandatoryUntil - this.now()) / 1_000)
    if (seconds <= 0) return routingUnavailable()
    const error = status === 429
      ? { code: "rate_limit_exceeded", message: "Provider rate limit reached. Retry after the current window expires." }
      : { code: "upstream_unavailable", message: "The provider is temporarily unavailable." }
    return Response.json({ error }, { status, headers: { "retry-after": String(seconds) } })
  }

  private readyAt(key: string): number {
    if ((this.pinned && this.pinned !== key) || this.blocked.has(key) || this.admissionBlocked.has(key)) return Infinity
    const attempt = this.attempts.get(key)
    if (attempt && attempt.count >= MAX_PER_TARGET) return Infinity
    const target = this.target(key)
    if (this.needsProbe(key) && this.probeBlocked(key, target, this.now())) return Infinity
    // Model rejections can be resolved by the next model on the same provider.
    if (this.reserveFallback && !this.isPinned && this.count === MAX_DISPATCHES - 1
      && this.rejections.every(r => r.kind !== "model" && r.target.owner === target.owner && r.target.provider === target.provider)) return Infinity
    // A sibling key or alias is not an independent fallback for the rejected scope.
    if (this.rejections.some(r => r.key !== key && sameRetryScope(target, r.target, r.kind, r.dimension))) return Infinity
    const now = this.now()
    const cooldown = this.traffic.cooldown(target, now)
    if (cooldown && (!this.cooldown || this.cooldown.until <= now || cooldown.until < this.cooldown.until)) {
      this.cooldown = {
        ...cooldown,
        // Public hints pair the selected status with public floors only;
        // internal-scope floors still block admission via mandatoryUntil().
        mandatoryUntil: Math.max(cooldown.mandatoryUntil ?? 0, this.traffic.publicMandatoryUntil(target, now)),
      }
    }
    const cooldownUntil = cooldown?.until === attempt?.ignoreCooldownUntil ? 0 : cooldown?.until ?? 0
    return Math.max(attempt?.readyAt ?? 0, cooldownUntil, this.traffic.mandatoryUntil(target, now))
  }

  canDispatch(key: string) {
    if (this.stopped || this.attempts.get(key)?.round === this.round) return false
    const target = this.target(key)
    const now = this.now()
    if (this.needsProbe(key) && this.probeBlocked(key, target, now)) return false
    return this.readyAt(key) <= now
  }

  private probeBlocked(key: string, target: RetryTarget, now: number) {
    for (const kind of FAILURE_KINDS) {
      if (!this.traffic.probeHeld(target, kind, now)) continue
      const claim = this.probeClaims.get(key)?.get(kind)
      if (!claim || claim.expiresAt <= now || !this.traffic.probeHeld(target, kind, now, claim.id)) return true
    }
    return false
  }

  hasDispatched(keys: string[]) { return keys.some(key => this.attempts.has(key)) }

  /** Rotate the stable scheduler order after the most recent dispatch. */
  orderedTargets(keys: string[]) {
    const index = this.cursor === undefined ? -1 : keys.indexOf(this.cursor)
    return index < 0 ? keys : [...keys.slice(index + 1), ...keys.slice(0, index + 1)]
  }

  /** Only actual inference POSTs count, including fallback to a different owner. */
  dispatched(key: string) {
    this.owner ??= this.target(key).owner
    const dispatchedAt = this.now()
    this.traffic.dispatched(this.owner, this.count > 0, dispatchedAt)
    const count = (this.attempts.get(key)?.count ?? 0) + 1
    this.attempts.set(key, { count, round: this.round, dispatchedAt, readyAt: Infinity })
    this.cursor = key
    this.dispatches++
    this.rpmWakeUsed = false
    this.rpmWakeAt = undefined
  }

  succeeded() {
    if (!this.cursor) return
    this.traffic.succeeded(this.target(this.cursor), this.attempts.get(this.cursor)!.dispatchedAt, this.now())
  }

  releaseProbeClaim(key: string) {
    const claims = this.probeClaims.get(key)
    if (!claims) return
    const now = this.now()
    for (const claim of claims.values()) this.traffic.releaseProbe(claim.id, now)
    this.probeClaims.delete(key)
  }

  needsProbe(key: string) {
    const target = this.target(key)
    const now = this.now()
    return FAILURE_KINDS.some(kind => this.traffic.hasEpisode(target, kind, now))
  }

  claimProbe(key: string) {
    if (!this.needsProbe(key)) return true
    const target = this.target(key)
    const now = this.now()
    const claims = this.probeClaims.get(key) ?? new Map<UpstreamFailureClass, { id: string; expiresAt: number }>()
    const acquired: Array<{ kind: UpstreamFailureClass; id: string }> = []
    for (const kind of FAILURE_KINDS) {
      if (!this.traffic.hasEpisode(target, kind, now)) continue
      const held = claims.get(kind)
      if (held && held.expiresAt > now && this.traffic.probeHeld(target, kind, now)) continue
      const id = this.traffic.tryClaimProbe(target, kind, now)
      if (!id) {
        for (const item of acquired) {
          this.traffic.releaseProbe(item.id, now)
          claims.delete(item.kind)
        }
        if (!claims.size) this.probeClaims.delete(key)
        return false
      }
      claims.set(kind, { id, expiresAt: now + 300_000 })
      acquired.push({ kind, id })
    }
    this.probeClaims.set(key, claims)
    return true
  }

  block(key: string) { this.blocked.add(key); this.releaseProbeClaim(key) }
  pin(key: string) { this.pinned = key }
  get isPinned() { return this.pinned !== undefined }
  useMember(index: number) { return this.pinnedMember === undefined || this.pinnedMember === index }
  rememberMember(index: number) { if (this.isPinned && this.pinnedMember === undefined) this.pinnedMember = index }
  readyTargets() { return this.orderedTargets([...this.attempts.keys()]).filter(key => this.canDispatch(key)) }
  retireUnadmittedReady(keys: string[]) {
    for (const key of keys) if (!this.admissionBlocked.has(key)) this.block(key)
  }

  scheduleAdmission(reason: "rpm_limit" | "tpm_limit" | "concurrency_limit" | "mixed_limits", retryAfter: number | undefined, keys: string[] = []) {
    for (const key of keys) { this.admissionBlocked.add(key); this.releaseProbeClaim(key) }
    if (reason !== "concurrency_limit" && !this.rpmWakeUsed && retryAfter !== undefined && retryAfter >= 0) {
      this.rpmWakeAt = Math.min(this.rpmWakeAt ?? Infinity, this.now() + retryAfter)
    }
    if (reason !== "rpm_limit" && reason !== "tpm_limit") this.concurrencyBlocked = true
  }

  failed(
    key: string,
    status: number,
    headers: Headers,
    kind = classifyUpstreamFailure(status, "", headers),
    dimension?: FailureDimension,
    opts: { forecast?: boolean } = {},
  ) {
    const attempt = this.attempts.get(key)
    if (!attempt) return false
    const target = this.target(key)
    const now = this.now()
    attempt.ignoreCooldownUntil = undefined
    const originalHint = retryAfterMs(headers, now)
    let hint = originalHint
    // SDKs may prefer retry-after-ms. Only expose the effective delay to the client.
    headers.delete("retry-after-ms")
    headers.delete("retry-after")
    const transient = kind === "rate-limit" || kind === "retryable"
    const deferrable = transient || kind === "quota" || kind === "cooldown" || (kind === "model" && status === 429)
    let deferredUntil = now
    const priorCooldownUntil = this.traffic.cooldown(target, now)?.until
    if (deferrable && hint !== undefined && hint > 0) {
      const publicStatus = opts.forecast ? null : (transient || (kind === "quota" && status === 429) ? status : null)
      deferredUntil = this.traffic.defer(target, kind, publicStatus, now + hint, now, attempt.dispatchedAt, { dimension, forecast: opts.forecast })
      hint = Math.max(0, deferredUntil - now)
      const mandatoryDelay = this.traffic.mandatoryUntil(target, now) - now
      headers.set("retry-after", String(Math.ceil((opts.forecast ? originalHint! : mandatoryDelay > 0 ? mandatoryDelay : hint) / 1_000)))
    } else if (deferrable && hint === 0) {
      headers.set("retry-after", "0")
    } else if (hint === undefined && (kind === "rate-limit" || kind === "retryable" || kind === "quota")) {
      deferredUntil = this.traffic.defer(target, kind, null, now, now, attempt.dispatchedAt, { dimension })
      if (transient && priorCooldownUntil === undefined) attempt.ignoreCooldownUntil = deferredUntil
    }
    this.releaseProbeClaim(key)
    if (kind === "non-retryable" || headers.get("x-should-retry")?.trim().toLowerCase() === "false") {
      this.terminal = true
      return false
    }
    this.rejections.push({ key, target, kind, dimension })
    this.reason = kind === "quota" ? "quota_exhausted" : "no_retryable_targets"
    if (!transient || this.exhausted || attempt.count >= MAX_PER_TARGET) return false
    const exponential = 500 * 2 ** (this.count - 1) + this.random() * 100
    const delay = hint !== undefined && hint > 0
      ? hint
      : deferredUntil > now ? Math.min(deferredUntil - now, exponential) : exponential
    attempt.readyAt = now + delay
    return this.affordable(attempt.readyAt)
  }

  private affordable(at: number) {
    return at < this.deadline && Math.ceil(at - this.now()) <= this.remaining
  }

  /** Kept for transport callers; same-target probe preference is removed. */
  preferredProbe(keys: string[]): string | undefined { void keys; return undefined }

  /** Kept for transport callers; recovery waits use the ordinary request budget. */
  async waitForProbe(key: string, signal: AbortSignal, keys?: string[]) {
    void key
    void signal
    void keys
    return false
  }

  private async waitUntil(at: number, signal: AbortSignal) {
    signal.throwIfAborted()
    const start = this.now()
    const delay = Math.max(0, Math.ceil(at - start))
    if (delay > this.remaining || start + delay >= this.deadline) {
      this.reason = "deadline"
      return false
    }
    if (delay) {
      await this.wait(delay, signal)
      signal.throwIfAborted()
      // A busy event loop can resume well after the requested timer.
      this.remaining -= Math.max(delay, Math.floor(this.now() - start))
    }
    this.round++
    return !this.exhausted
  }

  async nextRound(signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.stopped) return false
    const interval = this.concurrencyBlocked ? CONCURRENCY_POLL_MS[this.concurrencyPolls] : undefined
    const pollAt = interval === undefined ? Infinity : this.now() + interval
    let wakeAt = Math.min(pollAt, this.rpmWakeAt ?? Infinity)
    for (const key of this.attempts.keys()) wakeAt = Math.min(wakeAt, this.readyAt(key))
    this.concurrencyBlocked = false
    this.admissionBlocked.clear()
    if (!Number.isFinite(wakeAt) || !await this.waitUntil(wakeAt, signal)) return false
    if (pollAt <= this.now()) this.concurrencyPolls++
    if (this.rpmWakeAt !== undefined && this.rpmWakeAt <= this.now()) {
      this.rpmWakeAt = undefined
      this.rpmWakeUsed = true
    }
    return true
  }
}
