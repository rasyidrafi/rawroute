import { createHmac } from "node:crypto"
import type { Database } from "bun:sqlite"
import { collectionPrefix } from "@rawroute/platform/server/storage-config"
import { openSecret } from "./identity"
import { projectSnapshot } from "./projection"
import { bumpSyncRevision } from "../analytics"
import { gatewayKeyHash } from "../key-identity"
import { invalidateDays } from "./source"
import type { Link } from "./types"

type KeyDocument = Record<string, unknown> & { id?: string; key?: string; keyHash?: string; keyChangedAt?: string; createdAt?: string }
type AliasRow = { localKeyId: string; fingerprint: string }

function canonicalTime(value: unknown): value is string {
  if (typeof value !== "string") return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

function maxTime(...values: string[]) {
  return values.sort().at(-1)!
}

function transitionTime(db: Database, workspaceId: string, localKeyId: string, proposed: string) {
  const latest = db.query<{ validFrom: string }, [string, string]>(`
    SELECT validFrom FROM sync_key_aliases WHERE workspaceId = ? AND localKeyId = ?
    ORDER BY validFrom DESC LIMIT 1
  `).get(workspaceId, localKeyId)?.validFrom
  if (!latest || latest < proposed) return proposed
  return new Date(Date.parse(latest) + 1).toISOString()
}

function localKeyHash(key: KeyDocument) {
  const keyHash = typeof key.keyHash === "string" && key.keyHash || undefined
  const value = typeof key.key === "string" ? key.key : ""
  return keyHash || value.trim() ? gatewayKeyHash({ keyHash, key: value }) : undefined
}

function localFingerprint(link: Link, key: KeyDocument) {
  const hash = localKeyHash(key)
  if (!hash) return undefined
  return createHmac("sha256", openSecret(link.secret)).update(hash, "utf8").digest("hex")
}

function keyCollection(workspaceId: string, db?: Database) {
  return `${collectionPrefix(db)}_workspaces/${workspaceId}/apiKeys`
}

function collectionWorkspace(collection: string) {
  const [root, workspaceId, leaf, extra] = collection.split("/")
  if (leaf === "apiKeys" && extra === undefined && workspaceId && root === `${collectionPrefix()}_workspaces`) return workspaceId
  return undefined
}

function aliasStart(link: Link, key: KeyDocument) {
  // keyChangedAt is written atomically with key creation and rotation. Old rows
  // lack that proof, so their current value is known only from pairing onward.
  const proof = canonicalTime(key.keyChangedAt) ? key.keyChangedAt : undefined
  return proof ? maxTime(link.syncFrom, proof) : maxTime(link.syncFrom, link.createdAt)
}

function insertAlias(db: Database, workspaceId: string, peerId: string, localKeyId: string, fingerprint: string, validFrom: string, validUntil: string | null) {
  if (validUntil !== null && validUntil <= validFrom) return false
  const result = db.query(`
    INSERT OR IGNORE INTO sync_key_aliases (workspaceId, peerId, localKeyId, fingerprint, validFrom, validUntil)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(workspaceId, peerId, localKeyId, fingerprint, validFrom, validUntil)
  return result.changes > 0
}

function setAliasEnd(db: Database, workspaceId: string, peerId: string, localKeyId: string, validUntil: string) {
  const result = db.query(`
    UPDATE sync_key_aliases SET validUntil = ?
    WHERE workspaceId = ? AND peerId = ? AND localKeyId = ? AND validUntil IS NULL AND validFrom < ?
  `).run(validUntil, workspaceId, peerId, localKeyId, validUntil)
  return result.changes > 0
}

function installCurrentAlias(db: Database, workspaceId: string, peerId: string, localKeyId: string, fingerprint: string, validFrom: string) {
  const open = db.query<{ fingerprint: string; validFrom: string }, [string, string, string]>(`
    SELECT fingerprint, validFrom FROM sync_key_aliases
    WHERE workspaceId = ? AND peerId = ? AND localKeyId = ? AND validUntil IS NULL
    ORDER BY validFrom COLLATE BINARY
  `).all(workspaceId, peerId, localKeyId)
  const covered = open.find(alias => alias.fingerprint === fingerprint && alias.validFrom <= validFrom)
  let changed = false
  for (const alias of open) {
    if (alias === covered) continue
    if (alias.validFrom < validFrom) {
      const ended = db.query(`
        UPDATE sync_key_aliases SET validUntil = ?
        WHERE workspaceId = ? AND peerId = ? AND localKeyId = ? AND fingerprint = ? AND validFrom = ? AND validUntil IS NULL
      `).run(validFrom, workspaceId, peerId, localKeyId, alias.fingerprint, alias.validFrom)
      changed = ended.changes > 0 || changed
    } else {
      const removed = db.query(`
        DELETE FROM sync_key_aliases WHERE workspaceId = ? AND peerId = ? AND localKeyId = ? AND fingerprint = ? AND validFrom = ? AND validUntil IS NULL
      `).run(workspaceId, peerId, localKeyId, alias.fingerprint, alias.validFrom)
      changed = removed.changes > 0 || changed
    }
  }
  if (!covered) changed = insertAlias(db, workspaceId, peerId, localKeyId, fingerprint, validFrom, null) || changed
  return changed
}

function workspaceLinks(db: Database, workspaceId: string) {
  const rows = db.query<Link, [string]>(`
    SELECT * FROM sync_links WHERE workspaceId = ?
    ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, generation DESC, createdAt DESC, linkId COLLATE BINARY
  `).all(workspaceId)
  const seen = new Set<string>()
  return rows.filter(link => {
    if (seen.has(link.peerId)) return false
    seen.add(link.peerId)
    return true
  })
}

function activeSnapshots(db: Database, link: Link) {
  return db.query<{ id: string }, [string, string]>(`
    SELECT DISTINCT snapshot.id AS id FROM sync_days AS day
    JOIN sync_snapshots AS snapshot ON snapshot.id = day.snapshot
    WHERE day.workspaceId = ? AND day.originNodeId = ? AND day.snapshot IS NOT NULL
    ORDER BY snapshot.id COLLATE BINARY
  `).all(link.workspaceId, link.peerId).map(row => row.id)
}

function reprojectAndBump(db: Database, link: Link) {
  for (const snapshot of activeSnapshots(db, link)) projectSnapshot(db, link, snapshot)
  bumpSyncRevision(db, link.workspaceId)
}

function hasFingerprintHistory(db: Database, workspaceId: string, peerId: string, fingerprint: string) {
  return Boolean(db.query("SELECT 1 FROM sync_key_aliases WHERE workspaceId = ? AND peerId = ? AND fingerprint = ? LIMIT 1")
    .get(workspaceId, peerId, fingerprint))
}

export function isKeyCollection(collection: string): boolean {
  return collectionWorkspace(collection) !== undefined
}

/** Seed only the interval whose current key value can be established. */
export function seedAliases(db: Database, link: Link): void {
  const rows = db.query<{ document_id: string; data: string }, [string]>(
    "SELECT document_id, data FROM rawroute_documents WHERE collection_path = ? ORDER BY document_id COLLATE BINARY",
  ).all(keyCollection(link.workspaceId, db))
  let changed = false
  for (const row of rows) {
    let key: KeyDocument
    try {
      key = JSON.parse(row.data) as KeyDocument
    } catch {
      throw new Error("SYNC_ALIAS_KEY_DATA_INVALID")
    }
    const fingerprint = localFingerprint(link, key)
    if (!fingerprint) continue
    const start = aliasStart(link, key)
    changed = installCurrentAlias(db, link.workspaceId, link.peerId, row.document_id, fingerprint, start) || changed
  }
  if (changed) {
    invalidateDays(db, link.workspaceId)
    reprojectAndBump(db, link)
  }
}

/** Apply an API-key lifecycle transition in the document transaction. */
export function keyChanged(db: Database, collection: string, before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined): boolean | undefined {
  if (!isKeyCollection(collection)) return undefined
  const workspaceId = collectionWorkspace(collection)
  if (!workspaceId) return undefined
  const beforeKey = before as KeyDocument | undefined
  const afterKey = after as KeyDocument | undefined
  const localKeyId = (afterKey?.id ?? beforeKey?.id)
  if (!localKeyId) return undefined

  const beforeHash = beforeKey ? localKeyHash(beforeKey) : undefined
  const afterHash = afterKey ? localKeyHash(afterKey) : undefined
  if (beforeHash === afterHash) return undefined

  const links = workspaceLinks(db, workspaceId)
  if (!links.length) return undefined
  const proposedAt = afterKey && canonicalTime(afterKey.keyChangedAt) ? afterKey.keyChangedAt : new Date().toISOString()
  const transitionAt = transitionTime(db, workspaceId, localKeyId, proposedAt)
  let changed = false
  for (const link of links) {
    if (beforeKey) {
      const oldFingerprint = localFingerprint(link, beforeKey)
      if (oldFingerprint) {
        const ended = setAliasEnd(db, workspaceId, link.peerId, localKeyId, transitionAt)
        changed = ended || changed
        if (!ended) {
          const start = aliasStart(link, beforeKey)
          changed = insertAlias(db, workspaceId, link.peerId, localKeyId, oldFingerprint, start, transitionAt) || changed
        }
      }
    }
    if (afterKey) {
      const newFingerprint = localFingerprint(link, afterKey)
      if (newFingerprint) {
        const start = !beforeKey && !hasFingerprintHistory(db, workspaceId, link.peerId, newFingerprint)
          ? link.syncFrom
          : transitionAt
        changed = installCurrentAlias(db, workspaceId, link.peerId, localKeyId, newFingerprint, start) || changed
      }
    }
  }

  if (changed) {
    invalidateDays(db, workspaceId)
    for (const link of links) reprojectAndBump(db, link)
    return true
  }
  return undefined
}

export function exportFingerprint(db: Database, link: Link, keyId: string, at: string): string {
  if (!canonicalTime(at)) return ""
  const rows = db.query<AliasRow, [string, string, string, string, string]>(`
    SELECT localKeyId, fingerprint FROM sync_key_aliases
    WHERE workspaceId = ? AND peerId = ? AND localKeyId = ? AND validFrom <= ?
      AND (validUntil IS NULL OR validUntil > ?)
    ORDER BY fingerprint COLLATE BINARY
  `).all(link.workspaceId, link.peerId, keyId, at, at)
  return rows.length === 1 ? rows[0]!.fingerprint : ""
}

export function resolveAlias(db: Database, link: Link, fingerprint: string, at: string): string | null | "!conflict" {
  if (!canonicalTime(at)) return null
  const rows = db.query<AliasRow, [string, string, string, string, string]>(`
    SELECT localKeyId, fingerprint FROM sync_key_aliases
    WHERE workspaceId = ? AND peerId = ? AND fingerprint = ? AND validFrom <= ?
      AND (validUntil IS NULL OR validUntil > ?)
    ORDER BY localKeyId COLLATE BINARY
  `).all(link.workspaceId, link.peerId, fingerprint, at, at)
  return rows.length > 1 ? "!conflict" : rows[0]?.localKeyId ?? null
}
