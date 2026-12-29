import { callPeer } from "./peer"
import { mapConcurrent } from "@rawroute/platform/server/concurrency"
import { localNodeId, syncTransaction, type Day, type Link, type Manifest } from "./types"
import { validDay } from "./wire"

// A restored writer can eventually increment its counter beyond the installed
// revision. Require the writer's own publication history to include that exact
// revision AND digest before superseding it, even for explicit empty days.
const batch = 250

export async function acceptHistory(link: Link, value: unknown) {
  if (!value || typeof value !== "object") throw new Error("SYNC_INVALID")
  const { installed, unchanged } = value as Record<string, unknown>
  if (!Array.isArray(installed) || !Array.isArray(unchanged) || installed.length > batch || unchanged.length > batch) throw new Error("SYNC_INVALID")
  const prior = installed.map(validDay)
  const matching = unchanged.map(validDay)
  await syncTransaction(link, db => {
    const node = localNodeId(db)
    const known = db.query(`SELECT 1 FROM sync_day_history WHERE workspaceId=? AND originNodeId=? AND day=? AND revision=? AND digest=?`)
    for (const day of prior) {
      if (!known.get(link.workspaceId, node, day.day, day.revision, day.digest)) throw new Error("SYNC_CONFLICT")
    }
    // An identical digest does not warrant another event transfer. Still move
    // the receiver's high-water mark forward, keeping the installed pointer.
    const advance = db.query(`UPDATE sync_days SET revision=? WHERE workspaceId=? AND originNodeId=? AND day=?
      AND revision<=? AND digest=? AND count=? AND snapshot IS NOT NULL`)
    for (const day of matching) {
      if (advance.run(day.revision, link.workspaceId, link.peerId, day.day, day.revision, day.digest, day.count).changes !== 1) throw new Error("SYNC_CONFLICT")
    }
  })
}

function differences(source: Day[], active: Day[]) {
  const latest = new Map(source.map(day => [day.day, day]))
  const installed: Day[] = []
  const unchanged: Day[] = []
  for (const prior of active) {
    const next = latest.get(prior.day)
    if (!next || next.revision < prior.revision || (next.revision === prior.revision && next.digest !== prior.digest)) throw new Error("SYNC_CONFLICT")
    if (next.revision === prior.revision) continue
    installed.push(prior)
    if (next.digest === prior.digest) unchanged.push(next)
  }
  return { installed, unchanged }
}

export async function reconcileLineage(link: Link, local: Manifest, remote: Manifest, signal: AbortSignal, phase: "push" | "pull" = "push") {
  const push = differences(local.source, remote.active)
  const pull = differences(remote.source, local.active)
  const { protocolVersion, linkId, runId, cutoff } = local
  const pages = Math.ceil(Math.max(push.installed.length, pull.installed.length) / batch)
  await mapConcurrent(Array.from({ length: pages }, (_, index) => index * batch), 1, async i => {
    signal.throwIfAborted()
    if (i < push.installed.length) {
      await acceptHistory(link, { installed: push.installed.slice(i, i + batch), unchanged: [] })
    }
    if (i < pull.installed.length || i < push.unchanged.length) {
      const history = { installed: pull.installed.slice(i, i + batch), unchanged: push.unchanged.slice(i, i + batch) }
      await callPeer(link, "manifest", { protocolVersion, linkId, runId, cutoff, cursor: 0, phase, history }, signal)
    }
    if (i < pull.unchanged.length) await acceptHistory(link, { installed: [], unchanged: pull.unchanged.slice(i, i + batch) })
  })
}
