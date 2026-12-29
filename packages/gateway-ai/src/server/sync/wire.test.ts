import { describe, expect, test } from "bun:test"
import { emptyUsageMeasures } from "../usage-projection"
import { snapshotDigest, validDay, validateManifest, validatePage, validatePull, validateRun } from "./wire"

const run = {
  protocolVersion: 1 as const,
  linkId: "link-1",
  runId: "run-1",
  cutoff: "2026-12-29T00:00:00.000Z",
}

function event(id = "event-1", fingerprint = "", authenticatedAt?: string) {
  return {
    id,
    fingerprint,
    completedAt: "2026-12-28T12:34:56.789Z",
    ...(authenticatedAt === undefined ? {} : { authenticatedAt }),
    model: "model-a",
    measures: { ...emptyUsageMeasures(), requests: 1 },
  }
}

const day = {
  day: "2026-12-28",
  revision: 1,
  count: 1,
  digest: "a".repeat(64),
}

describe("sync wire validation", () => {
  test("accepts v1 runs with extension fields", () => {
    expect(validateRun({ ...run, trace: "ignored" })).toEqual(run)
  })

  test("reports unsupported protocol versions separately", () => {
    expect(() => validateRun({ ...run, protocolVersion: 2 })).toThrow("SYNC_VERSION")
    expect(() => validatePull({ ...run, protocolVersion: 0, snapshot: day, cursor: 0 })).toThrow("SYNC_VERSION")
  })

  test("validates canonical days and requires positive revisions and lowercase SHA-256", () => {
    expect(validDay(day)).toEqual(day)
    expect(() => validDay({ ...day, day: "2026-02-30" })).toThrow("SYNC_INVALID")
    expect(() => validDay({ ...day, revision: 0 })).toThrow("SYNC_INVALID")
    expect(() => validDay({ ...day, digest: "A".repeat(64) })).toThrow("SYNC_INVALID")
  })

  test("accepts unmapped fingerprints and rejects noncanonical mapped fingerprints", () => {
    const page = { ...run, originNodeId: "node-1", snapshot: day, cursor: 0, events: [event()], done: true }
    expect(validatePage(page).events[0]?.fingerprint).toBe("")
    expect(validatePage({ ...page, events: [event("event-1", "f".repeat(64))] }).events[0]?.fingerprint).toBe("f".repeat(64))
    expect(() => validatePage({ ...page, events: [event("event-1", "A".repeat(64))] })).toThrow("SYNC_INVALID")
    expect(() => validatePage({ ...page, events: [{ ...event(), measures: { ...event().measures, successfulCostMicros: 10 } }] })).toThrow("SYNC_INVALID")
    expect(validatePage({ ...page, events: [event("event-1", "", "2026-12-28T12:34:00.000Z")] }).events[0]?.authenticatedAt).toBe("2026-12-28T12:34:00.000Z")
    expect(() => validatePage({ ...page, events: [event("event-1", "", "2026-12-28T12:34:00Z")] })).toThrow("SYNC_INVALID")
  })

  test("validates page, pull, and manifest shapes", () => {
    const page = { ...run, originNodeId: "node-1", snapshot: day, cursor: 0, events: [event()], done: true }
    expect(validatePage(page).done).toBe(true)
    expect(validatePull({ ...run, snapshot: day, cursor: 1 }).cursor).toBe(1)
    expect(validateManifest({ ...run, source: [day], active: [], next: null }).source).toEqual([day])
    expect(() => validatePage({ ...page, events: Array.from({ length: 501 }, (_, index) => event(`event-${index}`)) })).toThrow("SYNC_INVALID")
    expect(() => validatePage({ ...page, events: [event("event-1"), { ...event("event-2"), model: "x".repeat(1024 * 1024) }] })).toThrow("SYNC_INVALID")
    expect(() => validatePull({ ...run, snapshot: day, cursor: 2 })).toThrow("SYNC_INVALID")
  })
})

describe("versioned canonical snapshot digest", () => {
  test("requires sorted unique IDs and ignores measure object key order", () => {
    const first = event("a")
    const second = event("b", "b".repeat(64))
    const reversed = Object.fromEntries(Object.entries(second.measures).reverse()) as typeof second.measures
    expect(snapshotDigest([first, second])).toBe(snapshotDigest([first, { ...second, measures: reversed }]))
    expect(() => snapshotDigest([second, first])).toThrow("SYNC_INVALID")
    expect(() => snapshotDigest([first, first])).toThrow("SYNC_INVALID")
  })

  test("distinguishes event content and has a stable empty snapshot digest", () => {
    expect(snapshotDigest([])).toBe("6391550d0a615b564c4a1f58bbf83d3009690e7d814a23ab3a7cb754de3118d4")
    expect(snapshotDigest([event()])).not.toBe(snapshotDigest([event("event-1", "f".repeat(64))]))
    expect(snapshotDigest([event("event-1", "", "2026-12-28T12:34:00.000Z")])).not.toBe(snapshotDigest([event("event-1", "", "2026-12-28T12:34:01.000Z")]))
  })
})
