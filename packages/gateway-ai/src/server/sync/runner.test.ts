import { beforeEach, describe, expect, mock, test } from "bun:test"
import { usageEventMeasures } from "../usage-projection"
import type { Day, Link, Manifest, Page, Pull, Run, SyncEvent } from "./types"
import { snapshotDigest } from "./wire"

type PeerAction = "manifest" | "push" | "pull" | "revoke"
type LocalManifestHandler = (link: Link, run: Run, cursor: number) => Promise<Manifest>
type LocalPageHandler = (link: Link, pull: Pull) => Promise<Page>
type PeerHandler = (link: Link, action: PeerAction, payload: unknown, signal?: AbortSignal) => Promise<unknown>
type LineageHandler = (link: Link, local: Manifest, remote: Manifest, signal: AbortSignal, phase?: "pull") => Promise<void>

let localManifestHandler: LocalManifestHandler
let localPageHandler: LocalPageHandler
let peerHandler: PeerHandler
let lineageHandler: LineageHandler
let stageHandler: (link: Link, page: Page) => Promise<void>
const lineagePhases: Array<"push" | "pull"> = []

mock.module("./source", () => ({
  manifest: (link: Link, run: Run, cursor: number) => localManifestHandler(link, run, cursor),
  pullPage: (link: Link, pull: Pull) => localPageHandler(link, pull),
}))
mock.module("./lineage", () => ({
  reconcileLineage: (link: Link, local: Manifest, remote: Manifest, signal: AbortSignal, phase?: "pull") => lineageHandler(link, local, remote, signal, phase),
}))
mock.module("./peer", () => ({
  callPeer: (link: Link, action: PeerAction, payload: unknown, signal?: AbortSignal) => peerHandler(link, action, payload, signal),
}))
mock.module("./staging", () => ({
  stagePage: (link: Link, page: Page) => stageHandler(link, page),
}))
mock.module("./types", () => ({
  localNodeId: () => "node-b",
  syncTransaction: async <T>(_link: Link, callback: (db: unknown) => T | Promise<T>) => callback({}),
}))

const { exchange } = await import("./runner")

const link: Link = {
  linkId: "link-1",
  peerId: "node-a",
  peerKey: "peer-key",
  workspaceId: "workspace-b",
  role: "B",
  origin: "https://a.example",
  syncFrom: "2026-01-01T00:00:00.000Z",
  secret: "secret",
  status: "active",
  generation: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
}

const run: Run = {
  protocolVersion: 1,
  linkId: link.linkId,
  runId: "run-1",
  cutoff: "2026-01-05T00:00:00.000Z",
}

const pushes: Page[] = []
const pulls: Pull[] = []
const staged: Page[] = []
const phases: string[] = []
const timeline: string[] = []
const progressCalls: Array<["push" | "pull", number]> = []

function event(id: string, completedAt: string): SyncEvent {
  const source = {
    gatewayKeyId: "key-b",
    gatewayModelId: "model-a",
    completedAt,
    status: 200,
    durationMs: 12,
    inputTokens: 2,
    outputTokens: 3,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 5,
    costMicros: 11,
    pricingConfidence: "exact",
    usageAvailable: true,
    usageCompleteness: "complete",
    cacheUsageKnown: true,
  }
  return {
    id,
    fingerprint: "f".repeat(64),
    completedAt,
    model: "model-a",
    measures: usageEventMeasures(source),
  }
}

function day(dayValue: string, events: SyncEvent[], revision = 1): Day {
  return { day: dayValue, revision, count: events.length, digest: snapshotDigest(events) }
}

function page(snapshot: Day, events: SyncEvent[], cursor: number, done: boolean, originNodeId: string): Page {
  return { ...run, snapshot, events, cursor, done, originNodeId }
}

function manifest(source: Day[], active: Day[], next: number | null = null): Manifest {
  return { ...run, source, active, next }
}

function reset() {
  pushes.length = 0
  pulls.length = 0
  staged.length = 0
  phases.length = 0
  timeline.length = 0
  progressCalls.length = 0
  lineagePhases.length = 0
  localManifestHandler = async () => manifest([], [])
  localPageHandler = async (_currentLink, request) => {
    pulls.push(request)
    throw new Error("unexpected local page request")
  }
  peerHandler = async (_currentLink, action, payload) => {
    if (action === "manifest") {
      const phase = (payload as { phase: string }).phase
      phases.push(phase)
      timeline.push(`manifest:${phase}`)
      return manifest([], [])
    }
    if (action === "push") {
      pushes.push(payload as Page)
      return { ok: true }
    }
    if (action === "pull") {
      pulls.push(payload as Pull)
      throw new Error("unexpected peer page request")
    }
    return { ok: true }
  }
  lineageHandler = async (_currentLink, _local, _remote, _signal, phase) => {
    lineagePhases.push(phase ?? "push")
  }
  stageHandler = async (_currentLink, incoming) => {
    staged.push(incoming)
  }
}

beforeEach(reset)

describe("B initiated sync exchange", () => {
  test("skips unchanged days and advances the peer through all phases", async () => {
    const bEvent = event("b-1", "2026-01-02T12:00:00.000Z")
    const aEvent = event("a-1", "2026-01-03T12:00:00.000Z")
    const bDay = day("2026-01-02", [bEvent], 4)
    const aDay = day("2026-01-03", [aEvent], 2)
    localManifestHandler = async () => manifest([bDay], [aDay])
    peerHandler = async (_currentLink, action, payload) => {
      if (action !== "manifest") throw new Error("unchanged exchange must not transfer pages")
      const phase = (payload as { phase: string }).phase
      phases.push(phase)
      timeline.push(`manifest:${phase}`)
      return phase === "push"
        ? manifest([aDay], [bDay])
        : manifest([aDay], [bDay])
    }

    await exchange(link, run, async (direction, count) => {
      progressCalls.push([direction, count])
      timeline.push(`progress:${direction}`)
    }, new AbortController().signal)

    expect(phases).toEqual(["push", "pull", "pull", "done"])
    expect(pushes).toHaveLength(0)
    expect(pulls).toHaveLength(0)
    expect(progressCalls).toEqual([["push", 0], ["pull", 0]])
    expect(lineagePhases).toEqual(["push", "pull"])
    expect(timeline).toEqual([
      "manifest:push",
      "progress:push",
      "manifest:pull",
      "manifest:pull",
      "manifest:done",
      "progress:pull",
    ])
  })

  test("compares both directions and advances cursors by event offsets", async () => {
    const bEvents = [
      event("b-1", "2026-01-02T12:00:00.000Z"),
      event("b-2", "2026-01-02T12:01:00.000Z"),
      event("b-3", "2026-01-02T12:02:00.000Z"),
    ]
    const aEvents = [
      event("a-1", "2026-01-03T12:00:00.000Z"),
      event("a-2", "2026-01-03T12:01:00.000Z"),
      event("a-3", "2026-01-03T12:02:00.000Z"),
    ]
    const oldB = day("2026-01-02", [event("old-b", "2026-01-02T11:00:00.000Z")], 1)
    const oldA = day("2026-01-03", [event("old-a", "2026-01-03T11:00:00.000Z")], 1)
    const bDay = day("2026-01-02", bEvents, 2)
    const aDay = day("2026-01-03", aEvents, 2)
    const remotePage = (cursor: number) => page(
      aDay,
      cursor === 0 ? aEvents.slice(0, 2) : aEvents.slice(2),
      cursor,
      cursor === 2,
      link.peerId,
    )
    localManifestHandler = async () => manifest([bDay], staged.length ? [aDay] : [oldA])
    localPageHandler = async (_currentLink, request) => {
      pulls.push(request)
      return page(
        bDay,
        request.cursor === 0 ? bEvents.slice(0, 2) : bEvents.slice(2),
        request.cursor,
        request.cursor === 2,
        "node-b",
      )
    }
    peerHandler = async (_currentLink, action, payload) => {
      if (action === "manifest") {
        const phase = (payload as { phase: string }).phase
        phases.push(phase)
        return phase === "push" ? manifest([aDay], [oldB]) : manifest([aDay], [bDay])
      }
      if (action === "push") {
        pushes.push(payload as Page)
        return { ok: true }
      }
      if (action === "pull") {
        const request = payload as Pull
        pulls.push(request)
        return remotePage(request.cursor)
      }
      return { ok: true }
    }

    await exchange(link, run, async (direction, count) => {
      progressCalls.push([direction, count])
    }, new AbortController().signal)

    expect(pushes.map(item => item.cursor)).toEqual([0, 2])
    expect(pulls.filter(item => item.snapshot.day === aDay.day).map(item => item.cursor)).toEqual([0, 2])
    expect(staged.map(item => item.cursor)).toEqual([0, 2])
    expect(phases).toEqual(["push", "pull", "pull", "done"])
    expect(progressCalls).toEqual([["push", 3], ["pull", 3]])
  })

  test("restarts a direction when a source revision changes", async () => {
    const firstEvent = event("b-1", "2026-01-02T12:00:00.000Z")
    const revisedEvent = event("b-2", "2026-01-02T12:01:00.000Z")
    const oldSource = day("2026-01-02", [firstEvent], 1)
    const revisedSource = day("2026-01-02", [revisedEvent], 2)
    let localReads = 0
    let localPages = 0
    localManifestHandler = async () => {
      localReads++
      return manifest([localReads === 1 ? oldSource : revisedSource], [])
    }
    localPageHandler = async (_currentLink, request) => {
      localPages++
      if (localPages === 1) throw new Error("SYNC_REVISION")
      return page(revisedSource, [revisedEvent], request.cursor, true, "node-b")
    }
    peerHandler = async (_currentLink, action, payload) => {
      if (action === "manifest") {
        const phase = (payload as { phase: string }).phase
        phases.push(phase)
        return phase === "push" ? manifest([], []) : manifest([], [revisedSource])
      }
      if (action === "push") {
        pushes.push(payload as Page)
        return { ok: true }
      }
      return { ok: true }
    }

    await exchange(link, run, async (direction, count) => {
      progressCalls.push([direction, count])
    }, new AbortController().signal)

    expect(localReads).toBeGreaterThanOrEqual(2)
    expect(localPages).toBe(2)
    expect(pushes).toHaveLength(1)
    expect(pushes[0]?.snapshot).toEqual(revisedSource)
    expect(progressCalls).toEqual([["push", 1], ["pull", 0]])
  })

  test("refreshes the remote manifest when a pulled snapshot advances", async () => {
    const staleEvent = event("a-1", "2026-01-03T12:00:00.000Z")
    const currentEvent = event("a-2", "2026-01-03T12:01:00.000Z")
    const staleSource = day("2026-01-03", [staleEvent], 1)
    const currentSource = day("2026-01-03", [currentEvent], 2)
    let pullManifests = 0
    localManifestHandler = async () => manifest([], staged.length ? [currentSource] : [])
    peerHandler = async (_currentLink, action, payload) => {
      if (action === "manifest") {
        const phase = (payload as { phase: string }).phase
        phases.push(phase)
        if (phase === "pull") {
          pullManifests++
          return manifest([pullManifests === 1 ? staleSource : currentSource], [])
        }
        return phase === "done" ? manifest([currentSource], []) : manifest([], [])
      }
      if (action === "pull") {
        const request = payload as Pull
        pulls.push(request)
        return page(currentSource, [currentEvent], request.cursor, true, link.peerId)
      }
      throw new Error("no upload is expected while only A has a changed day")
    }

    await exchange(link, run, async (direction, count) => {
      progressCalls.push([direction, count])
    }, new AbortController().signal)

    expect(phases).toEqual(["push", "pull", "pull", "pull", "done"])
    expect(pulls.map(item => item.snapshot.revision)).toEqual([1, 2])
    expect(staged).toHaveLength(1)
    expect(progressCalls).toEqual([["push", 0], ["pull", 1]])
  })

  test("stops on a lower source revision instead of publishing restored data", async () => {
    const sourceEvent = event("b-1", "2026-01-02T12:00:00.000Z")
    const activeEvent = event("b-2", "2026-01-02T12:01:00.000Z")
    const source = day("2026-01-02", [sourceEvent], 2)
    const active = day("2026-01-02", [activeEvent], 3)
    localManifestHandler = async () => manifest([source], [])
    peerHandler = async (_currentLink, action, payload) => {
      if (action !== "manifest") throw new Error("restore conflict must stop before transfer")
      phases.push((payload as { phase: string }).phase)
      return manifest([], [active])
    }

    await expect(exchange(link, run, async (direction, count) => {
      progressCalls.push([direction, count])
    }, new AbortController().signal)).rejects.toThrow("SYNC_CONFLICT")

    expect(phases).toEqual(["push"])
    expect(pushes).toHaveLength(0)
  })

  test("treats a missing previously active day as a restore conflict", async () => {
    const aEvent = event("a-1", "2026-01-03T12:00:00.000Z")
    const oldActive = day("2026-01-03", [aEvent], 2)
    localManifestHandler = async () => manifest([], [oldActive])
    peerHandler = async (_currentLink, action, payload) => {
      if (action !== "manifest") throw new Error("a missing source day must stop before transfer")
      phases.push((payload as { phase: string }).phase)
      return manifest([], [])
    }

    await expect(exchange(link, run, async (direction, count) => {
      progressCalls.push([direction, count])
    }, new AbortController().signal)).rejects.toThrow("SYNC_CONFLICT")

    expect(phases).toEqual(["push", "pull"])
    expect(progressCalls).toEqual([["push", 0]])
  })

  test("does not finish when a fresh final manifest detects drift", async () => {
    const bEvent = event("b-1", "2026-01-02T12:00:00.000Z")
    const aEvent = event("a-1", "2026-01-03T12:00:00.000Z")
    const changedAEvent = event("a-2", "2026-01-03T12:01:00.000Z")
    const bDay = day("2026-01-02", [bEvent], 2)
    const aDay = day("2026-01-03", [aEvent], 2)
    const changedA = day("2026-01-03", [changedAEvent], 3)
    let pullManifests = 0
    localManifestHandler = async () => manifest([bDay], [aDay])
    peerHandler = async (_currentLink, action, payload) => {
      if (action !== "manifest") throw new Error("unexpected transfer in a stable initial comparison")
      const phase = (payload as { phase: string }).phase
      phases.push(phase)
      if (phase === "pull") {
        pullManifests++
        return manifest(pullManifests === 1 ? [aDay] : [changedA], [bDay])
      }
      return manifest([aDay], [bDay])
    }

    await expect(exchange(link, run, async (direction, count) => {
      progressCalls.push([direction, count])
    }, new AbortController().signal)).rejects.toThrow("SYNC_REVISION")

    expect(phases).toEqual(["push", "pull", "pull"])
    expect(progressCalls).toEqual([["push", 0]])
  })

  test("rejects malformed page origins before sending a page", async () => {
    const outgoing = event("b-1", "2026-01-02T12:00:00.000Z")
    const source = day("2026-01-02", [outgoing], 1)
    localManifestHandler = async () => manifest([source], [])
    localPageHandler = async (_currentLink, request) => page(source, [outgoing], request.cursor, true, link.peerId)
    peerHandler = async (_currentLink, action, payload) => {
      if (action === "manifest") {
        phases.push((payload as { phase: string }).phase)
        return manifest([], [])
      }
      throw new Error("invalid local origin must not be sent")
    }

    await expect(exchange(link, run, async () => undefined, new AbortController().signal)).rejects.toThrow("SYNC_PROTOCOL")
    expect(phases).toEqual(["push"])
  })
})
