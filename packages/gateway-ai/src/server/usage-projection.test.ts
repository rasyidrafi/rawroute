import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createUsageProjectionSchema, eventUsageBuckets, projectSqliteUsage, usageCalendarBucket, type UsageBucket } from "./usage-projection"

test("cached event bounds follow half-hour DST folds, late arrivals and timezone changes", () => {
  const original = process.env.TIMEZONE
  try {
    for (const [zone, completedAt] of [
      ["Australia/Lord_Howe", "2025-04-05T14:35:00.000Z"],
      ["Australia/Lord_Howe", "2025-04-05T14:59:59.999Z"],
      ["Australia/Lord_Howe", "2025-04-05T15:00:00.000Z"],
      ["Australia/Lord_Howe", "2025-04-05T14:35:00.000Z"],
      ["Asia/Kathmandu", "2025-04-05T14:35:00.000Z"],
    ] as const) {
      process.env.TIMEZONE = zone
      for (const bucket of eventUsageBuckets("w", { completedAt })) {
        expect(bucket).toMatchObject(usageCalendarBucket(completedAt, bucket.granularity))
        bucket.bucketEnd = "mutated"
      }
    }
  } finally {
    if (original === undefined) delete process.env.TIMEZONE
    else process.env.TIMEZONE = original
  }
})

test("SQLite append and correction preserve exact successful spend in both intervals", () => {
  const db = new Database(":memory:")
  try {
    createUsageProjectionSchema(db)
    const event = { completedAt: "2025-01-01T12:00:00.000Z", gatewayKeyId: "k", status: 200, costMicros: Number.MAX_SAFE_INTEGER - 10 }
    const failed = { ...event, status: 500, costMicros: 10 }
    db.transaction(() => {
      projectSqliteUsage(db, "c", "w", undefined, event)
      projectSqliteUsage(db, "c", "w", undefined, failed)
      projectSqliteUsage(db, "c", "w", failed, { ...failed, costMicros: 9 })
    })()
    const rows = db.query<UsageBucket, []>("SELECT * FROM usage_buckets").all()
    expect(rows).toHaveLength(2)
    for (const row of rows) expect(row).toMatchObject({ requests: 2, failedRequests: 1, successfulCostMicros: event.costMicros, costMicros: Number.MAX_SAFE_INTEGER - 1 })
  } finally {
    db.close()
  }
})
