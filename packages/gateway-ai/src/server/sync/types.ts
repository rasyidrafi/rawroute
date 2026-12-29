import type { Database } from "bun:sqlite"
import { getDatabase, withTransaction } from "@rawroute/platform/server/database"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import type { UsageMeasures } from "../usage-projection"

export interface Link {
  linkId: string
  peerId: string
  peerKey: string
  workspaceId: string
  role: "A" | "B"
  origin: string
  syncFrom: string
  secret: string
  status: "active" | "revoked"
  generation: number
  createdAt: string
}

export interface SyncEvent {
  id: string
  fingerprint: string
  completedAt: string
  authenticatedAt?: string
  model: string
  measures: UsageMeasures
}

export interface Day {
  day: string
  revision: number
  count: number
  digest: string
}

export interface Run {
  protocolVersion: 1
  linkId: string
  runId: string
  cutoff: string
}

export interface Pull extends Run {
  snapshot: Day
  cursor: number
}

export interface Page extends Pull {
  originNodeId: string
  events: SyncEvent[]
  done: boolean
}

export interface Manifest extends Run {
  source: Day[]
  active: Day[]
  next: number | null
}

export type Progress = (direction: "push" | "pull", count: number) => Promise<void>

export function localNodeId(db: Database): string {
  const identity = db.query<{ nodeId: string }, []>("SELECT nodeId FROM sync_identity WHERE singleton = 1").get()
  if (!identity) throw new Error("SYNC_IDENTITY")
  return identity.nodeId
}

export function activeLink(db: Database): Link | undefined {
  return db.query<Link, []>("SELECT * FROM sync_links WHERE status = 'active'").get() ?? undefined
}

// Recheck inside the queue: an unlink may have committed during network I/O.
export function syncTransaction<T>(link: Link, fn: (db: Database) => T | Promise<T>, afterCommit?: (result: T) => void): Promise<T> {
  return runInWorkspace({ id: link.workspaceId }, () => withTransaction<T>(async () => {
    const db = getDatabase()
    const current = activeLink(db)
    if (!current || current.linkId !== link.linkId || current.generation !== link.generation || current.workspaceId !== link.workspaceId) throw new Error("SYNC_REVOKED")
    if (current.peerId !== link.peerId || current.peerKey !== link.peerKey || current.role !== link.role) throw new Error("SYNC_IDENTITY")
    return fn(db)
  }, afterCommit))
}
