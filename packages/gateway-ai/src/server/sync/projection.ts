import type { Database } from "bun:sqlite"
import { addUsageBucket, emptyUsageMeasures, usageCalendarBucket, usageMeasures, validUsageInteger, type UsageBucket, type UsageMeasures } from "../usage-projection"
import type { Link } from "./types"

type PeerEvent = {
  originNodeId: string
  eventId: string
  fingerprint: string
  completedAt: string
  authenticatedAt: string | null
  model: string
  measures: string
}
type AliasResult = { localKeyId: string | null; mapping: "pending" | "mapped" | "conflict" }
type AliasRow = { fingerprint: string; localKeyId: string; validFrom: string; validUntil: string | null }
type ProjectionValue = Pick<UsageBucket, typeof usageMeasures[number] | "latestEventAt" | "latestSuccessAt">

function invalid(code: string): never { throw new Error(`SYNC_${code}`) }

function usageModel(originNodeId: string, model: string) {
  return `peer:${originNodeId}:${model}`
}

function readMeasures(value: string): UsageMeasures {
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch { return invalid("EVENT_INVALID") }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return invalid("EVENT_INVALID")
  const measures = parsed as Record<string, unknown>
  const result = emptyUsageMeasures()
  for (const name of usageMeasures) {
    const measure = measures[name]
    if (name === "durationSumMs") {
      if (typeof measure !== "number" || !Number.isFinite(measure) || measure < 0) return invalid("EVENT_INVALID")
    } else if (!validUsageInteger(measure)) return invalid("EVENT_INVALID")
    result[name] = measure as number
  }
  if (result.requests !== 1 || result.successfulCostMicros > result.costMicros) return invalid("EVENT_INVALID")
  for (const name of usageMeasures) {
    if ((name.endsWith("CoveredRequests") || ["pricedRequests", "unpricedRequests", "failedRequests", "durationCount"].includes(name)) && result[name] > result.requests) return invalid("EVENT_INVALID")
  }
  return result
}

function eventBucket(workspaceId: string, event: PeerEvent, localKeyId: string, measures: UsageMeasures): UsageBucket {
  const interval = usageCalendarBucket(event.completedAt, "hourly")
  const successful = measures.statusCoveredRequests === 1 && measures.failedRequests === 0
  return {
    workspaceId, granularity: "hourly", ...interval, gatewayKeyId: localKeyId,
    gatewayModelId: usageModel(event.originNodeId, event.model), provenance: "runtime",
    ...measures, latestEventAt: event.completedAt, latestSuccessAt: successful ? event.completedAt : null,
  }
}

function resolveSnapshotAliases(db: Database, link: Link, events: PeerEvent[]) {
  const fingerprints = [...new Set(events.map(event => event.fingerprint).filter(Boolean))]
  const rows = fingerprints.length
    ? db.query<AliasRow, string[]>(`SELECT fingerprint, localKeyId, validFrom, validUntil FROM sync_key_aliases
      WHERE workspaceId = ? AND peerId = ? AND fingerprint IN (SELECT value FROM json_each(?))
      ORDER BY fingerprint COLLATE BINARY, localKeyId COLLATE BINARY, validFrom COLLATE BINARY`).all(link.workspaceId, link.peerId, JSON.stringify(fingerprints))
    : []
  const byFingerprint = new Map<string, AliasRow[]>()
  for (const row of rows) byFingerprint.set(row.fingerprint, [...(byFingerprint.get(row.fingerprint) || []), row])
  const result = new Map<string, AliasResult>()
  for (const event of events) {
    const identityAt = event.authenticatedAt ?? event.completedAt
    const candidates = (byFingerprint.get(event.fingerprint) || []).filter(row => row.validFrom <= identityAt && (row.validUntil === null || row.validUntil > identityAt))
    const localKeyIds = [...new Set(candidates.map(row => row.localKeyId))]
    const alias: AliasResult = localKeyIds.length > 1
      ? { localKeyId: null, mapping: "conflict" }
      : localKeyIds.length === 1 ? { localKeyId: localKeyIds[0]!, mapping: "mapped" }
        : { localKeyId: null, mapping: "pending" }
    result.set(event.eventId, alias)
  }
  return result
}

/** Rebuilds one staged peer snapshot. The caller owns the enclosing sync transaction. */
export function projectSnapshot(db: Database, link: Link, snapshot: string): void {
  const events = db.query<PeerEvent, string[]>(`SELECT originNodeId, eventId, fingerprint, completedAt, authenticatedAt, model, measures
    FROM sync_peer_events WHERE snapshot = ? ORDER BY eventId COLLATE BINARY`).all(snapshot)
  if (events.some(event => event.originNodeId !== link.peerId)) invalid("ORIGIN_INVALID")

  db.run("DELETE FROM sync_peer_buckets WHERE snapshot = ?", [snapshot])
  const buckets = new Map<string, UsageBucket>()
  const aliases = resolveSnapshotAliases(db, link, events)
  for (const event of events) {
    const at = new Date(event.completedAt)
    const identityAt = event.authenticatedAt === null ? undefined : new Date(event.authenticatedAt)
    if (!Number.isFinite(at.getTime()) || at.toISOString() !== event.completedAt
      || (identityAt && (!Number.isFinite(identityAt.getTime()) || identityAt.toISOString() !== event.authenticatedAt))
      || !event.eventId || !event.model) invalid("EVENT_INVALID")
    const measures = readMeasures(event.measures)
    const alias = aliases.get(event.eventId)!
    db.run("UPDATE sync_peer_events SET localKeyId = ?, mapping = ? WHERE snapshot = ? AND originNodeId = ? AND eventId = ?", [alias.localKeyId, alias.mapping, snapshot, event.originNodeId, event.eventId])
    if (alias.mapping !== "mapped" || !alias.localKeyId) continue
    const projected = eventBucket(link.workspaceId, event, alias.localKeyId, measures)
    const key = JSON.stringify([alias.localKeyId, projected.gatewayModelId, projected.bucketStart])
    buckets.set(key, addUsageBucket(buckets.get(key), projected))
  }

  for (const bucket of buckets.values()) {
    const value: ProjectionValue = { ...Object.fromEntries(usageMeasures.map(key => [key, bucket[key]])) as UsageMeasures, latestEventAt: bucket.latestEventAt, latestSuccessAt: bucket.latestSuccessAt }
    const sourceModel = bucket.gatewayModelId.slice(`peer:${link.peerId}:`.length)
    db.run("INSERT INTO sync_peer_buckets(snapshot, localKeyId, model, hour, bucket) VALUES(?, ?, ?, ?, ?)", [snapshot, bucket.gatewayKeyId, sourceModel, bucket.bucketStart, JSON.stringify(value)])
  }
}
