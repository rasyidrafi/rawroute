import type { Database } from "bun:sqlite"
import type { AnalyticsCoverage, UsageEvent } from "../contracts/domain"
import { addUsageBucket, emptyUsageMeasures, eventUsageBuckets, historicalFinancialUnavailableSql, usageBucketKey, usageCalendarBucket, usageEventMeasures, usageMeasures, validUsageInteger, type UsageBucket, type UsageMeasures } from "./usage-projection"

export interface UsageRangeResult {
  rows: UsageBucket[]
  totals: UsageMeasures
  financialUnavailableKeys: Set<string>
  coverage: AnalyticsCoverage
  stages: { bucketRows: number; rawRows: number; historyRows: number }
  gaps: Array<{ from: string | null; to: string | null }>
}
type Segment = { from: string; to: string; granularity: "daily" | "hourly" | "raw" }
type Selected = { row: UsageBucket; segment: Segment }
type PeerSource = { selected: Selected[]; rawRows: number; bucketRows: number }
type PeerEventRow = { originNodeId: string; eventId: string; completedAt: string; model: string; measures: string; localKeyId: string | null; mapping: "pending" | "mapped" | "conflict" }
type PeerBucketRow = { originNodeId: string; localKeyId: string | null; model: string; hour: string; bucket: string }

/** A disjoint calendar partition. Only the two incomplete physical hours need raw data. */
export function usageRangeSegments(from: string, to: string, hourly = false): Segment[] {
  if (!Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to)) || from > to) throw new Error("Invalid canonical usage range")
  if (from === to) return []
  const segments: Segment[] = []
  const hours = (start: string, end: string) => {
    if (start >= end) return
    const first = usageCalendarBucket(start, "hourly")
    const fullFrom = start === first.bucketStart ? start : first.bucketEnd
    const fullTo = usageCalendarBucket(end, "hourly").bucketStart
    if (fullFrom >= fullTo) {
      if (start < fullFrom && fullFrom < end) segments.push({ from: start, to: fullFrom, granularity: "raw" }, { from: fullFrom, to: end, granularity: "raw" })
      else segments.push({ from: start, to: end, granularity: "raw" })
      return
    }
    if (start < fullFrom) segments.push({ from: start, to: fullFrom, granularity: "raw" })
    segments.push({ from: fullFrom, to: fullTo, granularity: "hourly" })
    if (fullTo < end) segments.push({ from: fullTo, to: end, granularity: "raw" })
  }
  if (hourly) hours(from, to)
  else {
    const first = usageCalendarBucket(from, "daily")
    const fullFrom = from === first.bucketStart ? from : first.bucketEnd
    const fullTo = usageCalendarBucket(to, "daily").bucketStart
    if (fullFrom >= fullTo) hours(from, to)
    else {
      hours(from, fullFrom)
      segments.push({ from: fullFrom, to: fullTo, granularity: "daily" })
      hours(fullTo, to)
    }
  }
  return segments
}

function integer(field: string) {
  const value = `json_extract(data,'$.${field}')`
  return `(json_type(data,'$.${field}') IN ('integer','real') AND ${value} >= 0 AND ${value} <= 9007199254740991 AND ${value} = CAST(${value} AS INTEGER))`
}
const status = "(json_type(data,'$.status') IN ('integer','real') AND json_extract(data,'$.status') = CAST(json_extract(data,'$.status') AS INTEGER) AND json_extract(data,'$.status') BETWEEN 100 AND 599)"
const successful = `(${status} AND json_extract(data,'$.status') >= 200 AND json_extract(data,'$.status') < 300)`
const duration = "(json_type(data,'$.durationMs') IN ('integer','real') AND json_extract(data,'$.durationMs') >= 0 AND json_extract(data,'$.durationMs') <= 1.7976931348623157e308)"
const tokenFields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "totalTokens"] as const
const tokensKnown = `(${tokenFields.map(integer).join(" AND ")} AND (json_type(data,'$.usageAvailable') IS NULL OR json_type(data,'$.usageAvailable') = 'true') AND (json_type(data,'$.usageCompleteness') IS NULL OR json_extract(data,'$.usageCompleteness') = 'complete'))`
const rawExpressions: Record<typeof usageMeasures[number], string> = {
  cacheUsageCoveredRequests: `CASE WHEN ${cachePairKnown()} THEN 1 ELSE 0 END`,
  cacheUsageInputTokens: `CASE WHEN ${cachePairKnown()} THEN json_extract(data,'$.inputTokens') ELSE 0 END`,
  cacheUsageReadTokens: `CASE WHEN ${cachePairKnown()} THEN json_extract(data,'$.cacheReadTokens') ELSE 0 END`,
  requests: "1",
  ...Object.fromEntries(tokenFields.map(key => [key, `CASE WHEN ${integer(key)} THEN json_extract(data,'$.${key}') ELSE 0 END`])) as Record<typeof tokenFields[number], string>,
  costMicros: `CASE WHEN ${integer("costMicros")} THEN json_extract(data,'$.costMicros') ELSE 0 END`,
  successfulCostMicros: `CASE WHEN ${successful} AND ${integer("costMicros")} THEN json_extract(data,'$.costMicros') ELSE 0 END`,
  pricedRequests: `CASE WHEN ${successful} AND json_extract(data,'$.pricingConfidence') = 'exact' THEN 1 ELSE 0 END`,
  unpricedRequests: `CASE WHEN ${successful} AND COALESCE(json_extract(data,'$.pricingConfidence'),'') <> 'exact' THEN 1 ELSE 0 END`,
  failedRequests: `CASE WHEN ${status} AND NOT ${successful} THEN 1 ELSE 0 END`,
  statusCoveredRequests: `CASE WHEN ${status} THEN 1 ELSE 0 END`,
  durationCount: `CASE WHEN ${duration} THEN 1 ELSE 0 END`,
  durationSumMs: `CASE WHEN ${duration} THEN json_extract(data,'$.durationMs') ELSE 0 END`,
  tokenCoveredRequests: `CASE WHEN ${tokensKnown} THEN 1 ELSE 0 END`,
  costCoveredRequests: `CASE WHEN ${integer("costMicros")} THEN 1 ELSE 0 END`,
  financialCoveredRequests: `CASE WHEN ${status} AND (NOT ${successful} OR (${integer("costMicros")} AND (json_extract(data,'$.costMicros') = 0 OR (json_type(data,'$.gatewayKeyId') = 'text' AND length(json_extract(data,'$.gatewayKeyId')) > 0)))) THEN 1 ELSE 0 END`,
  modelCoveredRequests: "CASE WHEN json_type(data,'$.gatewayModelId') = 'text' AND length(json_extract(data,'$.gatewayModelId')) > 0 THEN 1 ELSE 0 END",
  pricingCoveredRequests: `CASE WHEN ${status} THEN 1 ELSE 0 END`,
}

function cachePairKnown() {
  return `(${integer("inputTokens")} AND ${integer("cacheReadTokens")} AND (json_type(data,'$.usageAvailable') IS NULL OR json_type(data,'$.usageAvailable') = 'true') AND (json_type(data,'$.cacheUsageKnown') = 'true' OR (json_type(data,'$.cacheUsageKnown') IS NULL AND ${tokensKnown})))`
}

function finish(selected: Selected[], histories: UsageBucket[], unavailable: Set<string>, gaps: UsageRangeResult["gaps"], stages: UsageRangeResult["stages"]): UsageRangeResult {
  for (const row of [...selected.map(item => item.row), ...histories]) {
    for (const key of usageMeasures) {
      if (key === "durationSumMs" ? !Number.isFinite(row[key]) || row[key] < 0 : !validUsageInteger(row[key])) throw new Error("Canonical usage measure is unavailable")
      if ((key.endsWith("CoveredRequests") || ["durationCount", "failedRequests", "pricedRequests", "unpricedRequests"].includes(key)) && row[key] > row.requests) throw new Error("Canonical usage coverage is unavailable")
    }
    if (row.successfulCostMicros > row.costMicros) throw new Error("Canonical financial measure is unavailable")
  }
  const byBucket = new Map<string, Selected>()
  if (histories.length) for (const item of selected) byBucket.set(usageBucketKey(item.row), item)
  // Strip the manifest's contribution from selected materializations, then add its
  // actual native interval exactly once. No legacy JSON or overlap heuristic is read.
  for (const source of histories) {
    const contributions = source.granularity === "hourly"
      ? [source, { ...source, granularity: "daily" as const, ...usageCalendarBucket(source.bucketStart, "daily") }]
      : [source]
    for (const contribution of contributions) {
      const item = byBucket.get(usageBucketKey(contribution))
      if (!item || item.segment.granularity === "raw") continue
      item.row = addUsageBucket(item.row, contribution, -1)
    }
  }
  const rows = [...selected.map(item => item.row), ...histories].filter(row => row.requests > 0)
  const totals = emptyUsageMeasures()
  for (const row of rows) {
    for (const key of usageMeasures) {
      totals[key] += row[key]
      if (key === "durationSumMs" ? !Number.isFinite(totals[key]) || totals[key] < 0 : !validUsageInteger(totals[key])) throw new Error("Canonical usage aggregate is unavailable")
    }
    if (row.financialCoveredRequests !== row.requests) unavailable.add(row.gatewayKeyId)
  }
  const coverage = {
    partial: gaps.length > 0 || unavailable.size > 0 || rows.some(row => !row.gatewayKeyId) || [totals.tokenCoveredRequests, totals.statusCoveredRequests, totals.costCoveredRequests, totals.modelCoveredRequests, totals.durationCount, totals.pricingCoveredRequests].some(count => count !== totals.requests),
    excludedSources: gaps.length, tokenCoveredRequests: totals.tokenCoveredRequests, statusCoveredRequests: totals.statusCoveredRequests,
    costCoveredRequests: totals.costCoveredRequests, modelCoveredRequests: totals.modelCoveredRequests,
    keyCoveredRequests: rows.filter(row => row.gatewayKeyId).reduce((sum,row) => sum + row.requests,0),
    durationCount: totals.durationCount, financialUnavailable: unavailable.size > 0, unsupportedTrendSources: 0,
  }
  return { rows, totals, coverage, financialUnavailableKeys: unavailable, stages, gaps }
}

type CoveredTokens = Pick<UsageMeasures, "totalTokens" | "tokenCoveredRequests">

/** Key detail counts measured token totals only. Mixed runtime buckets must be
 * re-aggregated: their persisted total also contains incomplete request values.
 * Historical aggregates cannot be split, so exclude any with unknown tokens. */
function excludeUnknownTokens(result: UsageRangeResult, from: string, to: string, readCovered: (row: UsageBucket, start: string, end: string) => CoveredTokens) {
  result.totals.totalTokens = 0
  result.totals.tokenCoveredRequests = 0
  for (const row of result.rows) {
    if (row.tokenCoveredRequests !== row.requests) {
      // Zero-covered rows contribute no measured tokens; skip the raw re-scan entirely.
      const covered = row.provenance === "historical" || row.tokenCoveredRequests === 0 ? { totalTokens: 0, tokenCoveredRequests: 0 } : readCovered(row, row.bucketStart > from ? row.bucketStart : from, row.bucketEnd < to ? row.bucketEnd : to)
      row.totalTokens = covered.totalTokens
      row.tokenCoveredRequests = covered.tokenCoveredRequests
    }
    result.totals.totalTokens += row.totalTokens
    result.totals.tokenCoveredRequests += row.tokenCoveredRequests
  }
  result.coverage.tokenCoveredRequests = result.totals.tokenCoveredRequests
  return result
}

function readSqliteUsageRangeInSnapshot(db: Database, workspaceId: string, collection: string, from: string, to: string, hourly = false, keyId?: string): UsageRangeResult {
  const selected: Selected[] = []
  let rawRows = 0
  let bucketRows = 0
  for (const segment of usageRangeSegments(from, to, hourly)) {
    let rows: UsageBucket[]
    if (segment.granularity === "raw") {
      const bounds = usageCalendarBucket(segment.from, "hourly")
      rows = db.query<UsageBucket, string[]>(`SELECT ? AS workspaceId, 'hourly' AS granularity, ? AS bucketStart, ? AS bucketEnd,
        CASE WHEN json_type(data,'$.gatewayKeyId') = 'text' THEN json_extract(data,'$.gatewayKeyId') ELSE '' END AS gatewayKeyId,
        CASE WHEN json_type(data,'$.gatewayModelId') = 'text' THEN json_extract(data,'$.gatewayModelId') ELSE '' END AS gatewayModelId, 'runtime' AS provenance,
        ${usageMeasures.map(key => `SUM(${rawExpressions[key]}) AS ${key}`).join(",")},
        MAX(json_extract(data,'$.completedAt')) AS latestEventAt,
        MAX(CASE WHEN ${successful} THEN json_extract(data,'$.completedAt') END) AS latestSuccessAt
        FROM usage_projection_raw_events WHERE collection_path = ? AND json_extract(data,'$.completedAt') >= ? AND json_extract(data,'$.completedAt') < ? ${keyId ? "AND json_extract(data,'$.gatewayKeyId') = ?" : ""}
        GROUP BY gatewayKeyId, gatewayModelId`).all(workspaceId, bounds.bucketStart, bounds.bucketEnd, collection, segment.from, segment.to, ...(keyId ? [keyId] : []))
      rawRows += rows.reduce((sum, row) => sum + row.requests, 0)
    } else {
      // The primary key already guarantees one materialization per time/key/model.
      rows = db.query<UsageBucket, string[]>(`SELECT workspaceId, granularity, bucketStart, bucketEnd, gatewayKeyId, gatewayModelId, provenance,
        ${usageMeasures.join(",")}, latestEventAt, latestSuccessAt
        FROM usage_buckets WHERE workspaceId = ? AND granularity = ? AND bucketStart >= ? AND bucketStart < ? AND bucketEnd <= ? ${keyId ? "AND gatewayKeyId = ?" : ""}
        ORDER BY bucketStart, gatewayKeyId, gatewayModelId`).all(workspaceId, segment.granularity, segment.from, segment.to, segment.to, ...(keyId ? [keyId] : []))
      bucketRows += rows.length
    }
    for (const row of rows) selected.push({ row, segment })
  }
  const peer = readPeerUsageRange(db, workspaceId, from, to, hourly, keyId)
  selected.push(...peer.selected)
  rawRows += peer.rawRows
  bucketRows += peer.bucketRows
  const histories = db.query<UsageBucket, string[]>(`SELECT workspaceId, granularity, bucketStart, bucketEnd, gatewayKeyId, gatewayModelId, 'historical' AS provenance,
    ${usageMeasures.map(key => `json_extract(measuresJson,'$.${key}') AS ${key}`).join(",")}, json_extract(measuresJson,'$.latestEventAt') AS latestEventAt, json_extract(measuresJson,'$.latestSuccessAt') AS latestSuccessAt
    FROM usage_projection_history WHERE workspaceId = ? AND disposition = 'included' AND bucketStart >= ? AND bucketEnd <= ? ${keyId ? "AND gatewayKeyId = ?" : ""}`).all(workspaceId, from, to, ...(keyId ? [keyId] : []))
  const omitted = db.query<{ gatewayKeyId: string; bucketStart: string | null; bucketEnd: string | null; omitted: number; unavailable: number }, string[]>(`SELECT gatewayKeyId, bucketStart, bucketEnd,
    CASE WHEN disposition = 'excluded' OR bucketStart IS NULL OR bucketEnd IS NULL OR ((bucketStart < ? OR bucketEnd > ?) AND COALESCE(json_extract(measuresJson,'$.requests'),1) > 0) THEN 1 ELSE 0 END AS omitted,
    CASE WHEN ${historicalFinancialUnavailableSql} THEN 1 ELSE 0 END AS unavailable
    FROM usage_projection_history WHERE workspaceId = ? AND disposition <> 'duplicate' AND (bucketStart IS NULL OR bucketStart < ?) AND (bucketEnd IS NULL OR bucketEnd > ?) ${keyId ? "AND (gatewayKeyId = '' OR gatewayKeyId = ?)" : ""}`).all(from, to, from, to, workspaceId, to, from, ...(keyId ? [keyId] : []))
  const result = finish(selected, histories, new Set(omitted.filter(row => row.unavailable).map(row => row.gatewayKeyId)), omitted.filter(row => row.omitted).map(row => ({ from: row.bucketStart, to: row.bucketEnd })), { bucketRows, rawRows, historyRows: histories.length })
  if (!keyId) return result
  return excludeUnknownTokens(result, from, to, (row, start, end) => {
    const namespace = row.gatewayModelId.startsWith("peer:") ? row.gatewayModelId.slice("peer:".length) : ""
    const separator = namespace.indexOf(":")
    if (separator > 0) {
      const originNodeId = namespace.slice(0, separator)
      const remoteModel = namespace.slice(separator + 1)
      return db.query<CoveredTokens, string[]>(`SELECT COALESCE(SUM(json_extract(e.measures,'$.totalTokens')),0) AS totalTokens, COUNT(*) AS tokenCoveredRequests
        FROM sync_peer_events e JOIN sync_days d ON d.workspaceId = ? AND d.originNodeId = e.originNodeId AND d.snapshot = e.snapshot
        WHERE e.originNodeId = ? AND e.completedAt >= ? AND e.completedAt < ? AND e.localKeyId = ? AND e.mapping = 'mapped'
          AND e.model = ? AND json_extract(e.measures,'$.tokenCoveredRequests') = 1`).get(workspaceId, originNodeId, start, end, keyId, remoteModel)!
    }
    return db.query<CoveredTokens, string[]>(`SELECT COALESCE(SUM(json_extract(data,'$.totalTokens')),0) AS totalTokens, COUNT(*) AS tokenCoveredRequests
      FROM usage_projection_raw_events WHERE collection_path = ? AND json_extract(data,'$.completedAt') >= ? AND json_extract(data,'$.completedAt') < ?
      AND json_extract(data,'$.gatewayKeyId') = ? AND COALESCE(json_extract(data,'$.gatewayModelId'),'') = ? AND ${tokensKnown}`).get(collection, start, end, keyId, row.gatewayModelId)!
  })
}

function peerUsageModel(originNodeId: string, model: string) { return `peer:${originNodeId}:${model}` }

function peerTablesReady(db: Database) {
  const names = ["sync_days", "sync_peer_events", "sync_peer_buckets"]
  return names.every(name => Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)))
}

function peerMeasures(value: string): Pick<UsageBucket, typeof usageMeasures[number] | "latestEventAt" | "latestSuccessAt"> {
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch { throw new Error("SYNC_PROJECTION_INVALID") }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("SYNC_PROJECTION_INVALID")
  const record = parsed as Record<string, unknown>
  const measures = emptyUsageMeasures()
  for (const name of usageMeasures) {
    const measure = record[name]
    if (name === "durationSumMs" ? typeof measure !== "number" || !Number.isFinite(measure) || measure < 0 : !validUsageInteger(measure)) throw new Error("SYNC_PROJECTION_INVALID")
    measures[name] = measure as number
  }
  if (measures.successfulCostMicros > measures.costMicros || measures.requests < 1) throw new Error("SYNC_PROJECTION_INVALID")
  for (const name of usageMeasures) if ((name.endsWith("CoveredRequests") || ["pricedRequests", "unpricedRequests", "failedRequests", "durationCount"].includes(name)) && measures[name] > measures.requests) throw new Error("SYNC_PROJECTION_INVALID")
  const latestEventAt = record.latestEventAt
  const latestSuccessAt = record.latestSuccessAt
  if (latestEventAt !== undefined && latestEventAt !== null && (typeof latestEventAt !== "string" || !Number.isFinite(Date.parse(latestEventAt)))) throw new Error("SYNC_PROJECTION_INVALID")
  if (latestSuccessAt !== undefined && latestSuccessAt !== null && (typeof latestSuccessAt !== "string" || !Number.isFinite(Date.parse(latestSuccessAt)))) throw new Error("SYNC_PROJECTION_INVALID")
  return { ...measures, latestEventAt: typeof latestEventAt === "string" ? latestEventAt : null, latestSuccessAt: typeof latestSuccessAt === "string" ? latestSuccessAt : null }
}

function peerBucket(workspaceId: string, originNodeId: string, model: string, localKeyId: string, at: string, granularity: "hourly" | "daily", value: string) {
  const interval = usageCalendarBucket(at, granularity)
  return {
    workspaceId, granularity, ...interval, gatewayKeyId: localKeyId, gatewayModelId: peerUsageModel(originNodeId, model), provenance: "runtime" as const,
    ...peerMeasures(value),
  }
}

function dailyBoundaryHours(from: string, to: string) {
  const intervals = new Map<string, ReturnType<typeof usageCalendarBucket>>()
  const addBoundary = (boundary: string) => {
    const before = usageCalendarBucket(new Date(Date.parse(boundary) - 1).toISOString(), "hourly")
    const after = usageCalendarBucket(boundary, "hourly")
    for (const interval of [before, after]) if (interval.bucketStart < boundary && interval.bucketEnd > boundary) intervals.set(interval.bucketStart, interval)
  }
  addBoundary(from)
  addBoundary(to)
  let cursor = from
  while (cursor < to) {
    const boundary = usageCalendarBucket(cursor, "daily").bucketEnd
    if (boundary >= to) break
    addBoundary(boundary)
    cursor = boundary
  }
  return [...intervals.values()]
}

function readPeerUsageRange(db: Database, workspaceId: string, from: string, to: string, hourly: boolean, keyId?: string): PeerSource {
  const selected: Selected[] = []
  let rawRows = 0
  let bucketRows = 0
  if (!peerTablesReady(db) || from >= to) return { selected, rawRows, bucketRows }
  const eventRows = (start: string, end: string) => db.query<PeerEventRow, string[]>(`SELECT e.originNodeId, e.eventId, e.completedAt, e.model, e.measures, e.localKeyId, e.mapping
    FROM sync_peer_events e JOIN sync_days d ON d.workspaceId = ? AND d.originNodeId = e.originNodeId AND d.snapshot = e.snapshot
    WHERE e.completedAt >= ? AND e.completedAt < ? AND e.mapping = 'mapped' AND e.localKeyId IS NOT NULL AND e.localKeyId <> '' ${keyId ? "AND e.localKeyId = ?" : ""}
    ORDER BY e.originNodeId COLLATE BINARY, e.completedAt, e.eventId COLLATE BINARY`).all(workspaceId, start, end, ...(keyId ? [keyId] : []))
  const bucketRowsFor = (start: string, end: string) => db.query<PeerBucketRow, string[]>(`SELECT d.originNodeId, b.localKeyId, b.model, b.hour, b.bucket
    FROM sync_peer_buckets b JOIN sync_days d ON d.workspaceId = ? AND d.snapshot = b.snapshot
    WHERE b.hour >= ? AND b.hour < ? AND b.localKeyId <> '' ${keyId ? "AND b.localKeyId = ?" : ""}
    ORDER BY d.originNodeId COLLATE BINARY, b.hour, b.localKeyId COLLATE BINARY, b.model COLLATE BINARY`).all(workspaceId, start, end, ...(keyId ? [keyId] : []))
  const appendEvents = (start: string, end: string, granularity: "hourly" | "daily", crossingOnly = false) => {
    if (start >= end) return
    for (const event of eventRows(start, end)) {
      const interval = usageCalendarBucket(event.completedAt, "hourly")
      if (crossingOnly) {
        const day = usageCalendarBucket(event.completedAt, "daily")
        if (interval.bucketStart >= day.bucketStart && interval.bucketEnd <= day.bucketEnd) continue
      }
      const measures = peerMeasures(event.measures)
      const successful = measures.statusCoveredRequests === 1 && measures.failedRequests === 0
      const value = JSON.stringify({ ...measures, latestEventAt: event.completedAt, latestSuccessAt: successful ? event.completedAt : null })
      selected.push({ row: peerBucket(workspaceId, event.originNodeId, event.model, event.localKeyId || "", event.completedAt, granularity, value), segment: { from: start, to: end, granularity: granularity === "hourly" ? "raw" : "daily" } })
      rawRows++
    }
  }
  for (const segment of usageRangeSegments(from, to, hourly)) {
    if (segment.granularity === "raw") {
      appendEvents(segment.from, segment.to, "hourly")
      continue
    }
    if (segment.granularity === "hourly") {
      for (const row of bucketRowsFor(segment.from, segment.to)) {
        const interval = usageCalendarBucket(row.hour, "hourly")
        if (interval.bucketStart !== row.hour || interval.bucketStart < segment.from || interval.bucketEnd > segment.to) continue
        selected.push({ row: peerBucket(workspaceId, row.originNodeId, row.model, row.localKeyId || "", row.hour, "hourly", row.bucket), segment })
        bucketRows++
      }
      continue
    }
    for (const row of bucketRowsFor(segment.from, segment.to)) {
      const interval = usageCalendarBucket(row.hour, "hourly")
      const day = usageCalendarBucket(row.hour, "daily")
      if (interval.bucketStart !== row.hour || interval.bucketStart < segment.from || interval.bucketEnd > segment.to || day.bucketStart < segment.from || day.bucketEnd > segment.to || interval.bucketEnd > day.bucketEnd) continue
      selected.push({ row: peerBucket(workspaceId, row.originNodeId, row.model, row.localKeyId || "", row.hour, "daily", row.bucket), segment })
      bucketRows++
    }
    for (const interval of dailyBoundaryHours(segment.from, segment.to)) {
      const start = interval.bucketStart > segment.from ? interval.bucketStart : segment.from
      const end = interval.bucketEnd < segment.to ? interval.bucketEnd : segment.to
      appendEvents(start, end, "daily", true)
    }
  }
  const grouped = new Map<string, Selected>()
  for (const item of selected) {
    const key = JSON.stringify([item.segment.granularity, item.segment.from, item.segment.to, usageBucketKey(item.row)])
    const previous = grouped.get(key)
    grouped.set(key, previous ? { ...previous, row: addUsageBucket(previous.row, item.row) } : item)
  }
  return { selected: [...grouped.values()], rawRows, bucketRows }
}

/** Local and peer reads share the caller's SQLite transaction snapshot. */
export function readSqliteUsageRange(db: Database, workspaceId: string, collection: string, from: string, to: string, hourly = false, keyId?: string): UsageRangeResult {
  return readSqliteUsageRangeInSnapshot(db, workspaceId, collection, from, to, hourly, keyId)
}

export function readMemoryUsageRange(workspaceId: string, buckets: ReadonlyMap<string, UsageBucket>, events: ReadonlyMap<string, UsageEvent>, eventsByHour: ReadonlyMap<string, ReadonlySet<string>>, from: string, to: string, hourly = false, keyId?: string): UsageRangeResult {
  const selected: Selected[] = []
  let rawRows = 0
  let bucketRows = 0
  for (const segment of usageRangeSegments(from, to, hourly)) {
    if (segment.granularity !== "raw") {
      for (const row of buckets.values()) {
        if ((keyId && row.gatewayKeyId !== keyId) || row.granularity !== segment.granularity || row.bucketStart < segment.from || row.bucketStart >= segment.to || row.bucketEnd > segment.to) continue
        selected.push({ row: { ...row }, segment })
        bucketRows++
      }
      continue
    }
    const grouped = new Map<string, UsageBucket>()
    // A short range contained within one physical hour has one indexed event set.
    const first = usageCalendarBucket(segment.from, "hourly")
    for (const id of eventsByHour.get(first.bucketStart) || []) {
      const event = events.get(id)
      if (!event || (keyId && event.gatewayKeyId !== keyId) || event.completedAt < segment.from || event.completedAt >= segment.to) continue
      const row = eventUsageBuckets(workspaceId, { ...event })[0]!
      grouped.set(usageBucketKey(row), addUsageBucket(grouped.get(usageBucketKey(row)), row))
      rawRows++
    }
    for (const row of grouped.values()) selected.push({ row, segment })
  }
  const result = finish(selected, [], new Set(), [], { bucketRows, rawRows, historyRows: 0 })
  if (!keyId) return result
  return excludeUnknownTokens(result, from, to, (row, start, end) => {
    const covered: CoveredTokens = { totalTokens: 0, tokenCoveredRequests: 0 }
    for (let cursor = start; cursor < end;) {
      const hour = usageCalendarBucket(cursor, "hourly")
      for (const id of eventsByHour.get(hour.bucketStart) || []) {
        const event = events.get(id)
        if (!event || event.gatewayKeyId !== keyId || (event.gatewayModelId || "") !== row.gatewayModelId || event.completedAt < start || event.completedAt >= end) continue
        const measures = usageEventMeasures({ ...event })
        if (!measures.tokenCoveredRequests) continue
        covered.totalTokens += measures.totalTokens
        covered.tokenCoveredRequests++
      }
      cursor = hour.bucketEnd
    }
    return covered
  })
}
