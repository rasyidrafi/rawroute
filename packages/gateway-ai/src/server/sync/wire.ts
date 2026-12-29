import { createHash } from "node:crypto"
import { usageMeasures, type UsageMeasures } from "../usage-projection"
import type { Day, Manifest, Page, Pull, Run, SyncEvent } from "./types"

const digestPattern = /^[0-9a-f]{64}$/
const utcMillisecondPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const maxPageEvents = 500
const maxPageBytes = 1024 * 1024
const snapshotDigestVersion = 1

function invalid(): never {
  throw new Error("SYNC_INVALID")
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}

function nonemptyString(value: unknown): string {
  if (typeof value !== "string" || !value || value.includes("\0") || !value.isWellFormed()) return invalid()
  return value
}

function utcMillisecond(value: unknown): string {
  if (typeof value !== "string" || !utcMillisecondPattern.test(value)) return invalid()
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) return invalid()
  return value
}

function cursor(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return invalid()
  return value
}

function validDigest(value: unknown): string {
  if (typeof value !== "string" || !digestPattern.test(value)) return invalid()
  return value
}

function validFingerprint(value: unknown): string {
  if (value === "") return value
  return validDigest(value)
}

function validateMeasures(value: unknown): UsageMeasures {
  const record = object(value)
  const measures = {} as UsageMeasures
  for (const key of usageMeasures) {
    const measure = record[key]
    if (key === "durationSumMs") {
      if (typeof measure !== "number" || !Number.isFinite(measure) || measure < 0) return invalid()
    } else if (typeof measure !== "number" || !Number.isSafeInteger(measure) || measure < 0) {
      return invalid()
    }
    measures[key] = measure
    if ((key.endsWith("Requests") || key === "durationCount") && measure > 1) return invalid()
  }
  const success = measures.statusCoveredRequests - measures.failedRequests
  if (measures.requests !== 1 || success !== measures.pricedRequests + measures.unpricedRequests
    || measures.successfulCostMicros !== success * measures.costMicros
    || (!measures.costCoveredRequests && measures.costMicros)
    || measures.financialCoveredRequests > measures.failedRequests + success * measures.costCoveredRequests
    || measures.pricingCoveredRequests !== measures.statusCoveredRequests
    || measures.cacheUsageInputTokens !== measures.cacheUsageCoveredRequests * measures.inputTokens
    || measures.cacheUsageReadTokens !== measures.cacheUsageCoveredRequests * measures.cacheReadTokens
    || (!measures.durationCount && measures.durationSumMs)) return invalid()
  return measures
}

function validateEvent(value: unknown): SyncEvent {
  const record = object(value)
  return {
    id: nonemptyString(record.id),
    fingerprint: validFingerprint(record.fingerprint),
    completedAt: utcMillisecond(record.completedAt),
    ...(record.authenticatedAt === undefined ? {} : { authenticatedAt: utcMillisecond(record.authenticatedAt) }),
    model: nonemptyString(record.model),
    measures: validateMeasures(record.measures),
  }
}

function validateRunRecord(value: unknown): { record: Record<string, unknown>; run: Run } {
  const record = object(value)
  if (record.protocolVersion !== 1) throw new Error("SYNC_VERSION")
  return {
    record,
    run: {
      protocolVersion: 1,
      linkId: nonemptyString(record.linkId),
      runId: nonemptyString(record.runId),
      cutoff: utcMillisecond(record.cutoff),
    },
  }
}

function validateCursor(value: unknown, count?: number): number {
  const result = cursor(value)
  if (count !== undefined && result > count) return invalid()
  return result
}

function pageByteLength(value: unknown): number {
  try {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) return invalid()
    return Buffer.byteLength(encoded, "utf8")
  } catch {
    return invalid()
  }
}

export function validateRun(value: unknown): Run {
  return validateRunRecord(value).run
}

export function validDay(value: unknown): Day {
  const record = object(value)
  if (typeof record.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(record.day)) return invalid()
  const parsedDay = new Date(`${record.day}T00:00:00.000Z`)
  if (!Number.isFinite(parsedDay.getTime()) || parsedDay.toISOString().slice(0, 10) !== record.day) return invalid()
  if (typeof record.revision !== "number" || !Number.isSafeInteger(record.revision) || record.revision < 1) return invalid()
  if (typeof record.count !== "number" || !Number.isSafeInteger(record.count) || record.count < 0) return invalid()
  return { day: record.day, revision: record.revision, count: record.count, digest: validDigest(record.digest) }
}

export function validatePage(value: unknown): Page {
  if (pageByteLength(value) > maxPageBytes) return invalid()
  const { record, run } = validateRunRecord(value)
  if (!Array.isArray(record.events) || record.events.length > maxPageEvents) return invalid()
  const snapshot = validDay(record.snapshot)
  const pageCursor = validateCursor(record.cursor, snapshot.count)
  const events = record.events.map(validateEvent)
  if (pageCursor + events.length > snapshot.count) return invalid()
  if (record.done !== true && record.done !== false) return invalid()
  if (record.done !== (pageCursor + events.length === snapshot.count) || (!events.length && snapshot.count !== 0)) return invalid()
  return {
    ...run,
    originNodeId: nonemptyString(record.originNodeId),
    snapshot,
    cursor: pageCursor,
    events,
    done: record.done,
  }
}

export function validatePull(value: unknown): Pull {
  const { record, run } = validateRunRecord(value)
  const snapshot = validDay(record.snapshot)
  return { ...run, snapshot, cursor: validateCursor(record.cursor, snapshot.count) }
}

export function validateManifest(value: unknown): Manifest {
  const { record, run } = validateRunRecord(value)
  if (!Array.isArray(record.source) || !Array.isArray(record.active)) return invalid()
  const next = record.next === null ? null : cursor(record.next)
  return { ...run, source: record.source.map(validDay), active: record.active.map(validDay), next }
}

/** Feed rows in SQLite BINARY order; no full-day JSON allocation. */
export function snapshotHasher() {
  const hash = createHash("sha256").update(`["rawroute-sync-snapshot",${snapshotDigestVersion},[`)
  let previous: Buffer | undefined
  return {
    add(event: SyncEvent) {
      const id = Buffer.from(event.id)
      if (previous) {
        if (Buffer.compare(previous, id) >= 0) return invalid()
        hash.update(",")
      }
      previous = id
      hash.update(JSON.stringify([event.id, event.fingerprint, event.completedAt, event.authenticatedAt ?? null, event.model, usageMeasures.map(key => event.measures[key])]))
    },
    digest: () => hash.update("]]").digest("hex"),
  }
}

export function snapshotDigest(events: Iterable<SyncEvent>): string {
  const hash = snapshotHasher()
  for (const event of events) hash.add(event)
  return hash.digest()
}
