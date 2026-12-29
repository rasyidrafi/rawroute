import { getDatabase, withTransaction } from "@rawroute/platform/server/database"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { initializeAiPersistence } from "../local-db"
import { fingerprint, identity } from "./identity"
import { nextSchedule } from "./scheduler"
import { terminalSyncErrors, type LinkedServerStatus } from "../../contracts/linked-servers"

type StoredLink = {
  linkId: string
  peerId: string
  peerKey: string
  role: "A" | "B"
  origin: string
  syncFrom: string
  status: "active" | "revoked"
}

type StoredRun = {
  leaseUntil: string | null
  finishedAt: string | null
  pushStatus: "pending" | "success" | "failed"
  pullStatus: "pending" | "success" | "failed"
  error: string | null
  nextAttempt: string | null
}

export async function linkedServerStatus(workspaceId: string): Promise<LinkedServerStatus> {
  initializeAiPersistence()
  return runInWorkspace({ id: workspaceId }, () => withTransaction(async () => {
    const db = getDatabase()
    const ownIdentity = identity(db)
    const stored = db.query<StoredLink, [string]>(
      "SELECT linkId, peerId, peerKey, role, origin, syncFrom, status FROM sync_links WHERE workspaceId = ? ORDER BY createdAt DESC LIMIT 1",
    ).get(workspaceId)

    if (!stored) return { nodeId: ownIdentity.nodeId, fingerprint: fingerprint(ownIdentity.publicKey), link: null }

    const lastPush = db.query<{ value: string | null }, [string]>(
      "SELECT MAX(COALESCE(finishedAt, startedAt)) AS value FROM sync_runs WHERE linkId = ? AND pushStatus = 'success'",
    ).get(stored.linkId)?.value ?? null
    const lastPull = db.query<{ value: string | null }, [string]>(
      "SELECT MAX(COALESCE(finishedAt, startedAt)) AS value FROM sync_runs WHERE linkId = ? AND pullStatus = 'success'",
    ).get(stored.linkId)?.value ?? null
    const latestRun = db.query<StoredRun, [string]>(
      "SELECT leaseUntil, finishedAt, pushStatus, pullStatus, error, nextAttempt FROM sync_runs WHERE linkId = ? ORDER BY startedAt DESC LIMIT 1",
    ).get(stored.linkId)
    const pending = db.query<{ count: number }, [string]>(
      "SELECT COUNT(*) AS count FROM sync_peer_events e JOIN sync_days d ON d.snapshot = e.snapshot WHERE d.workspaceId = ? AND e.mapping = 'pending'",
    ).get(workspaceId)?.count ?? 0
    const conflicts = db.query<{ count: number }, [string]>(
      "SELECT COUNT(*) AS count FROM sync_peer_events e JOIN sync_days d ON d.snapshot = e.snapshot WHERE d.workspaceId = ? AND e.mapping = 'conflict'",
    ).get(workspaceId)?.count ?? 0

    const now = Date.now()
    const running = stored.status === "active" && Boolean(latestRun?.leaseUntil && !latestRun.finishedAt
      && Date.parse(latestRun.leaseUntil) > now)
    const retryAt = latestRun?.nextAttempt && Number.isFinite(Date.parse(latestRun.nextAttempt)) ? latestRun.nextAttempt : null
    const nextRun = stored.status !== "active" || stored.role !== "B" || running || terminalSyncErrors.has(latestRun?.error ?? "")
      ? null
      : retryAt ?? (latestRun ? nextSchedule(new Date(now)).toISOString() : new Date(now).toISOString())
    const error = latestRun?.error && /^SYNC_[A-Z0-9_]+$/.test(latestRun.error) ? latestRun.error : null

    return {
      nodeId: ownIdentity.nodeId,
      fingerprint: fingerprint(ownIdentity.publicKey),
      link: {
        role: stored.role,
        peerId: stored.peerId,
        peerFingerprint: fingerprint(stored.peerKey),
        origin: stored.origin,
        syncFrom: stored.syncFrom,
        status: stored.status,
        lastPush,
        lastPull,
        nextRun,
        pending,
        conflicts,
        error,
        running,
      },
    }
  }))
}
