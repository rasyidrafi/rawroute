import { createHash } from "node:crypto"
import type { Protocol } from "../../contracts/domain"

const IDLE_TTL_MS = 15 * 60_000
const ABSOLUTE_TTL_MS = 2 * 60 * 60_000
const SUPPRESSION_MS = 5 * 60_000
const MAX_ENTRIES = 4_096
const MAX_ENTRIES_PER_CONSUMER = 1_024
const MAX_MEMBER_STATS = 8

export type ComboSessionContext = {
  workspaceId: string
  gatewayKeyId: string
  comboId: string
  revision: string
  protocol: Protocol
}

export type ComboTurn = { seq: number; generation: number }
export type ComboSuccessMetrics = { estimatedInput: number; inputTokens?: number; cachedTokens?: number }

type MemberAffinity = {
  ewmaHit?: number
  knownSamples: number
  nearZeroStreak: number
  smallNoBenefitStreak: number
  suppressedUntil?: number
}

type Entry = {
  consumerKey: string
  generation: number
  lastStartedSeq: number
  lastCommittedSeq: number
  lastAccessAt: number
  memberLimit: number
  mode: "ordered" | "sticky"
  memberIndex?: number
  firstSuccessAt?: number
  lastQualifyingSuccessAt?: number
  memberStats: Map<number, MemberAffinity>
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function readHeader(headers: Headers, names: string[], required: boolean) {
  const values: Array<{ name: string; value: string }> = []
  for (const name of names) {
    const raw = headers.get(name)
    if (raw === null) continue
    if (/[\u0000-\u001f\u007f-\u009f]/u.test(raw)) return { invalid: true as const }
    const value = raw.trim()
    if ((required && (value.length < 1 || value.length > 512)) || value.length > 512 || /[,\u0000-\u001f\u007f-\u009f]/u.test(value)) return { invalid: true as const }
    values.push({ name, value })
  }
  if (values.some(({ value }) => value !== values[0]?.value)) return { invalid: true as const }
  return { invalid: false as const, present: values.length > 0, value: values[0]?.value ?? "" }
}

const SESSION_HEADERS = [
  "session-id",
  "session_id",
  "x-session-id",
  "x-conversation-id",
  "x-claude-code-session-id",
] as const

/** Returns only a digest. Raw session and branch headers never leave this function. */
export function comboSessionKey(headers: Headers, context: ComboSessionContext): string | undefined {
  const family = readHeader(headers, [...SESSION_HEADERS], true)
  if (family.invalid) return undefined

  const thread = readHeader(headers, ["thread-id", "x-thread-id"], false)
  const agent = readHeader(headers, ["x-claude-code-agent-id"], false)
  const slot = readHeader(headers, ["x-slot-session-id"], false)
  if (thread.invalid || agent.invalid || slot.invalid) return undefined
  if ((!family.present || family.value === "") && (!thread.present || thread.value === "")) return undefined

  const sessionId = family.present ? family.value : thread.value
  const branchKey = [
    ["thread", thread.present ? thread.value : null],
    ["agent", agent.present ? agent.value : null],
    ["slot", slot.present ? slot.value : null],
  ]
  return digest(["combo/v1", context.workspaceId, context.gatewayKeyId, context.comboId, context.revision, context.protocol, sessionId, branchKey])
}

/** A hashed quota key used only for enforcing per-consumer store limits. */
export function comboSessionConsumerKey(context: Pick<ComboSessionContext, "workspaceId" | "gatewayKeyId">) {
  return digest(["combo-consumer/v1", context.workspaceId, context.gatewayKeyId])
}

function validCount(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0
}

export class ComboAffinityStore {
  private readonly entries = new Map<string, Entry>()
  private nextGeneration = 0
  private nextSequence = 0

  constructor(
    private readonly maxEntries = MAX_ENTRIES,
    private readonly maxEntriesPerConsumer = MAX_ENTRIES_PER_CONSUMER,
  ) {}

  beginTurn(key: string, now = Date.now(), consumerKey = key, memberCount = MAX_MEMBER_STATS): ComboTurn {
    this.pruneExpired(now)
    const memberLimit = Number.isSafeInteger(memberCount) ? Math.max(1, Math.min(MAX_MEMBER_STATS, memberCount)) : MAX_MEMBER_STATS
    let entry = this.entries.get(key)
    if (!entry) {
      this.ensureCapacity(consumerKey, now)
      entry = this.newEntry(consumerKey, now, memberLimit)
      this.entries.set(key, entry)
    }
    entry.memberLimit = memberLimit
    for (const index of entry.memberStats.keys()) if (index >= memberLimit) entry.memberStats.delete(index)
    while (entry.memberStats.size > memberLimit) {
      const oldest = entry.memberStats.keys().next().value
      if (oldest === undefined) break
      entry.memberStats.delete(oldest)
    }
    if (entry.memberIndex !== undefined && entry.memberIndex >= memberLimit) {
      entry.mode = "ordered"
      entry.memberIndex = undefined
      entry.firstSuccessAt = undefined
      entry.lastQualifyingSuccessAt = undefined
    }
    entry.lastAccessAt = now
    entry.lastStartedSeq = ++this.nextSequence
    return { seq: entry.lastStartedSeq, generation: entry.generation }
  }

  preferredMember(key: string, now = Date.now()): number | undefined {
    this.pruneExpired(now)
    const entry = this.entries.get(key)
    if (!entry) return undefined
    entry.lastAccessAt = now
    this.expirePreference(entry, now)
    const member = entry.memberIndex === undefined ? undefined : entry.memberStats.get(entry.memberIndex)
    if (entry.mode !== "sticky" || entry.memberIndex === undefined || (member?.suppressedUntil ?? 0) > now) return undefined
    return entry.memberIndex
  }

  recordSuccess(key: string, turn: ComboTurn, memberIndex: number, metrics: ComboSuccessMetrics, now = Date.now()) {
    const entry = this.entries.get(key)
    if (!entry || entry.generation !== turn.generation || turn.seq < entry.lastCommittedSeq) return false
    if (!Number.isSafeInteger(memberIndex) || memberIndex < 0 || memberIndex >= entry.memberLimit) return false

    this.expirePreference(entry, now)
    entry.lastCommittedSeq = turn.seq
    entry.lastAccessAt = now
    entry.memberIndex = memberIndex

    let member = entry.memberStats.get(memberIndex)
    if (!member) {
      if (entry.memberStats.size >= entry.memberLimit) {
        const oldest = entry.memberStats.keys().next().value
        if (oldest !== undefined) entry.memberStats.delete(oldest)
      }
      member = { knownSamples: 0, nearZeroStreak: 0, smallNoBenefitStreak: 0 }
    } else {
      entry.memberStats.delete(memberIndex)
    }
    entry.memberStats.set(memberIndex, member)

    let knownHit: number | undefined
    if (validCount(metrics.inputTokens) && validCount(metrics.cachedTokens)) {
      const ratio = metrics.inputTokens === 0 ? (metrics.cachedTokens === 0 ? 0 : 1) : metrics.cachedTokens / metrics.inputTokens
      knownHit = Math.max(0, Math.min(1, ratio))
      member.ewmaHit = member.ewmaHit === undefined ? knownHit : 0.75 * member.ewmaHit + 0.25 * knownHit
      member.knownSamples++
      member.nearZeroStreak = knownHit < 0.05 ? member.nearZeroStreak + 1 : 0
      if (member.nearZeroStreak >= 3) {
        member.suppressedUntil = now + SUPPRESSION_MS
        entry.mode = "ordered"
        entry.firstSuccessAt = undefined
        entry.lastQualifyingSuccessAt = undefined
        member.nearZeroStreak = 0
      }
    }

    const hasMeasuredBenefit = member.ewmaHit !== undefined && member.ewmaHit >= 0.5
    const estimatedInput = validCount(metrics.estimatedInput) ? metrics.estimatedInput : 0
    if (estimatedInput < 48_000 && !hasMeasuredBenefit) member.smallNoBenefitStreak++
    else member.smallNoBenefitStreak = 0
    if (member.smallNoBenefitStreak >= 2) {
      entry.mode = "ordered"
      entry.firstSuccessAt = undefined
      entry.lastQualifyingSuccessAt = undefined
    }

    const measuredEntry = validCount(metrics.cachedTokens)
      && metrics.cachedTokens >= 16_000
      && member.knownSamples >= 2
      && hasMeasuredBenefit
    const sizeEntry = estimatedInput >= 80_000 && (member.suppressedUntil ?? 0) <= now
    if (sizeEntry || measuredEntry) {
      if (entry.mode !== "sticky" || entry.firstSuccessAt === undefined) entry.firstSuccessAt = now
      entry.mode = "sticky"
      entry.lastQualifyingSuccessAt = now
      member.smallNoBenefitStreak = 0
    }
    return true
  }

  resetSession(key: string, now = Date.now()) {
    const entry = this.entries.get(key)
    if (entry) {
      const next = this.newEntry(entry.consumerKey, now, entry.memberLimit)
      next.lastStartedSeq = entry.lastStartedSeq
      next.lastCommittedSeq = entry.lastStartedSeq
      this.entries.set(key, next)
      return
    }
    this.ensureCapacity(key, now)
    const next = this.newEntry(key, now)
    next.lastCommittedSeq = this.nextSequence
    this.entries.set(key, next)
  }

  private newEntry(consumerKey: string, now: number, memberLimit = MAX_MEMBER_STATS): Entry {
    return {
      consumerKey,
      generation: ++this.nextGeneration,
      lastStartedSeq: this.nextSequence,
      lastCommittedSeq: 0,
      lastAccessAt: now,
      memberLimit,
      mode: "ordered",
      memberStats: new Map(),
    }
  }

  private expirePreference(entry: Entry, now: number) {
    if (entry.mode !== "sticky") return
    if ((entry.lastQualifyingSuccessAt === undefined || now - entry.lastQualifyingSuccessAt >= IDLE_TTL_MS)
      || (entry.firstSuccessAt !== undefined && now - entry.firstSuccessAt >= ABSOLUTE_TTL_MS)) {
      entry.mode = "ordered"
      entry.memberIndex = undefined
      entry.firstSuccessAt = undefined
      entry.lastQualifyingSuccessAt = undefined
    }
  }

  private pruneExpired(now: number) {
    for (const [key, entry] of this.entries) {
      if (entry.mode === "sticky" && (
        entry.lastQualifyingSuccessAt === undefined
        || now - entry.lastQualifyingSuccessAt >= IDLE_TTL_MS
        || (entry.firstSuccessAt !== undefined && now - entry.firstSuccessAt >= ABSOLUTE_TTL_MS)
      )) this.entries.delete(key)
    }
  }

  private ensureCapacity(consumerKey: string, now: number) {
    this.pruneExpired(now)
    const removeOldest = (matches: (entry: Entry) => boolean) => {
      let candidateKey: string | undefined
      let candidate: Entry | undefined
      for (const [key, entry] of this.entries) {
        if (matches(entry) && (!candidate || entry.lastAccessAt < candidate.lastAccessAt)) {
          candidateKey = key
          candidate = entry
        }
      }
      if (candidateKey !== undefined) this.entries.delete(candidateKey)
      return candidateKey !== undefined
    }

    while ([...this.entries.values()].filter(entry => entry.consumerKey === consumerKey).length >= this.maxEntriesPerConsumer) {
      if (!removeOldest(entry => entry.consumerKey === consumerKey)) break
    }
    while (this.entries.size >= this.maxEntries) {
      if (!removeOldest(() => true)) break
    }
  }
}

export const comboAffinity = new ComboAffinityStore()
