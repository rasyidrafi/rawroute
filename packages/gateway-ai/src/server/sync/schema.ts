import type { Database } from "bun:sqlite"

const schemaTable = "sync_schema"
export const syncSchemaVersion = 1
const validatedDatabases = new WeakSet<Database>()
type SyncIndexSpec = { table: string; name: string; columns: readonly string[]; unique?: number; partial?: number; sql?: string }

const requiredColumns = {
  sync_schema: ["singleton", "version"],
  sync_identity: ["singleton", "nodeId", "privateKey", "publicKey"],
  sync_invites: ["digest", "workspaceId", "expiresAt", "redeemer", "linkId", "result"],
  sync_links: ["linkId", "peerId", "peerKey", "workspaceId", "role", "origin", "syncFrom", "secret", "status", "generation", "createdAt"],
  sync_nonces: ["linkId", "nonce", "expiresAt"],
  sync_key_aliases: ["workspaceId", "peerId", "localKeyId", "fingerprint", "validFrom", "validUntil"],
  sync_days: ["workspaceId", "originNodeId", "day", "revision", "count", "digest", "snapshot", "cutoff"],
  sync_day_history: ["workspaceId", "originNodeId", "day", "revision", "digest"],
  sync_snapshots: ["id", "workspaceId", "originNodeId", "day", "revision", "count", "digest", "runId", "cutoff", "createdAt"],
  sync_peer_events: ["snapshot", "originNodeId", "eventId", "fingerprint", "completedAt", "authenticatedAt", "model", "measures", "localKeyId", "mapping"],
  sync_peer_buckets: ["snapshot", "localKeyId", "model", "hour", "bucket"],
  sync_runs: ["runId", "linkId", "generation", "cutoff", "startedAt", "leaseUntil", "finishedAt", "pushStatus", "pullStatus", "pushCount", "pullCount", "error", "nextAttempt", "attempt"],
  sync_stage_state: ["snapshot", "nextCursor", "complete"],
  sync_stage_pages: ["snapshot", "cursor", "endCursor", "digest", "done"],
} as const

const requiredIndexes: readonly SyncIndexSpec[] = [
  { table: "sync_links", name: "sync_links_active", columns: ["status"], unique: 1, partial: 1, sql: "where status = 'active'" },
  { table: "sync_invites", name: "sync_invites_workspace_expiry", columns: ["workspaceId", "expiresAt"] },
  { table: "sync_nonces", name: "sync_nonces_expiry", columns: ["expiresAt"] },
  { table: "sync_key_aliases", name: "sync_key_aliases_lookup", columns: ["workspaceId", "peerId", "fingerprint", "validFrom", "validUntil"] },
  { table: "sync_days", name: "sync_days_workspace_day", columns: ["workspaceId", "day", "originNodeId"] },
  { table: "sync_days", name: "sync_days_active_snapshot", columns: ["snapshot"], unique: 1, partial: 1, sql: "where snapshot is not null" },
  { table: "sync_snapshots", name: "sync_snapshots_day", columns: ["workspaceId", "originNodeId", "day", "revision"] },
  { table: "sync_peer_events", name: "sync_peer_events_range", columns: ["snapshot", "completedAt", "eventId"] },
  { table: "sync_peer_events", name: "sync_peer_events_event_id", columns: ["eventId", "originNodeId", "snapshot"] },
  { table: "sync_peer_events", name: "sync_peer_events_mapping", columns: ["snapshot", "mapping"] },
  { table: "sync_peer_buckets", name: "sync_peer_buckets_range", columns: ["localKeyId", "hour", "model", "snapshot"] },
  { table: "sync_runs", name: "sync_runs_link_started", columns: ["linkId", "startedAt"] },
] as const

const requiredForeignKeys = [
  { table: "sync_days", from: "snapshot", parent: "sync_snapshots", to: "id", onDelete: "SET NULL" },
  { table: "sync_peer_events", from: "snapshot", parent: "sync_snapshots", to: "id", onDelete: "CASCADE" },
  { table: "sync_peer_buckets", from: "snapshot", parent: "sync_snapshots", to: "id", onDelete: "CASCADE" },
  { table: "sync_runs", from: "linkId", parent: "sync_links", to: "linkId", onDelete: "CASCADE" },
  { table: "sync_stage_state", from: "snapshot", parent: "sync_snapshots", to: "id", onDelete: "CASCADE" },
  { table: "sync_stage_pages", from: "snapshot", parent: "sync_snapshots", to: "id", onDelete: "CASCADE" },
] as const

const requiredTriggers = [
  { name: "sync_days_history_after_insert", fragments: ["after insert on sync_days", "insert or ignore into sync_day_history", "new.digest is not null", "new.snapshot is null"] },
  { name: "sync_days_history_after_digest", fragments: ["after update of digest on sync_days", "insert or ignore into sync_day_history", "new.digest is not null", "new.snapshot is null"] },
] as const

export function readSyncSchemaVersion(database: Database): number | undefined | null {
  const exists = database.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(schemaTable)
  if (!exists) return undefined
  return database.query<{ version: number }, []>(`SELECT version FROM ${schemaTable} WHERE singleton = 1`).get()?.version ?? null
}

/** Installs the complete v1 layout. Call inside the startup or migration transaction. */
export function installSyncSchema(database: Database) {
  database.run(`CREATE TABLE ${schemaTable} (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL CHECK (version = ${syncSchemaVersion})
  )`)
  database.run(`INSERT INTO ${schemaTable} (singleton, version) VALUES (1, ${syncSchemaVersion})`)

  database.run(`CREATE TABLE sync_identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    nodeId TEXT NOT NULL UNIQUE,
    privateKey TEXT NOT NULL,
    publicKey TEXT NOT NULL
  )`)
  database.run(`CREATE TABLE sync_invites (
    digest TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL,
    expiresAt TEXT NOT NULL,
    redeemer TEXT,
    linkId TEXT,
    result TEXT
  )`)
  database.run(`CREATE TABLE sync_links (
    linkId TEXT PRIMARY KEY,
    peerId TEXT NOT NULL,
    peerKey TEXT NOT NULL,
    workspaceId TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('A', 'B')),
    origin TEXT NOT NULL,
    syncFrom TEXT NOT NULL,
    secret TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
    generation INTEGER NOT NULL CHECK (generation > 0),
    createdAt TEXT NOT NULL
  )`)
  database.run(`CREATE TABLE sync_nonces (
    linkId TEXT NOT NULL,
    nonce TEXT NOT NULL,
    expiresAt TEXT NOT NULL,
    PRIMARY KEY (linkId, nonce)
  )`)
  database.run(`CREATE TABLE sync_key_aliases (
    workspaceId TEXT NOT NULL,
    peerId TEXT NOT NULL,
    localKeyId TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    validFrom TEXT NOT NULL,
    validUntil TEXT,
    PRIMARY KEY (workspaceId, peerId, localKeyId, validFrom)
  )`)
  database.run(`CREATE TABLE sync_snapshots (
    id TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL,
    originNodeId TEXT NOT NULL,
    day TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    count INTEGER NOT NULL CHECK (count >= 0),
    digest TEXT NOT NULL,
    runId TEXT NOT NULL,
    cutoff TEXT NOT NULL,
    createdAt TEXT NOT NULL
  )`)
  database.run(`CREATE TABLE sync_days (
    workspaceId TEXT NOT NULL,
    originNodeId TEXT NOT NULL,
    day TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    count INTEGER NOT NULL CHECK (count >= 0),
    digest TEXT,
    snapshot TEXT,
    cutoff TEXT,
    PRIMARY KEY (workspaceId, originNodeId, day),
    FOREIGN KEY (snapshot) REFERENCES sync_snapshots (id) ON DELETE SET NULL
  )`)
  database.run(`CREATE TABLE sync_day_history (
    workspaceId TEXT NOT NULL,
    originNodeId TEXT NOT NULL,
    day TEXT NOT NULL,
    revision INTEGER NOT NULL,
    digest TEXT NOT NULL,
    PRIMARY KEY (workspaceId, originNodeId, day, revision)
  )`)
  database.run(`CREATE TABLE sync_peer_events (
    snapshot TEXT NOT NULL,
    originNodeId TEXT NOT NULL,
    eventId TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    completedAt TEXT NOT NULL,
    authenticatedAt TEXT,
    model TEXT NOT NULL,
    measures TEXT NOT NULL CHECK (json_valid(measures)),
    localKeyId TEXT,
    mapping TEXT NOT NULL DEFAULT 'pending' CHECK (mapping IN ('pending', 'mapped', 'conflict')),
    PRIMARY KEY (snapshot, eventId),
    FOREIGN KEY (snapshot) REFERENCES sync_snapshots (id) ON DELETE CASCADE
  )`)
  database.run(`CREATE TABLE sync_peer_buckets (
    snapshot TEXT NOT NULL,
    localKeyId TEXT NOT NULL,
    model TEXT NOT NULL,
    hour TEXT NOT NULL,
    bucket TEXT NOT NULL CHECK (json_valid(bucket)),
    PRIMARY KEY (snapshot, localKeyId, model, hour),
    FOREIGN KEY (snapshot) REFERENCES sync_snapshots (id) ON DELETE CASCADE
  )`)
  database.run(`CREATE TABLE sync_runs (
    runId TEXT PRIMARY KEY,
    linkId TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation > 0),
    cutoff TEXT NOT NULL,
    startedAt TEXT NOT NULL,
    leaseUntil TEXT,
    finishedAt TEXT,
    pushStatus TEXT NOT NULL,
    pullStatus TEXT NOT NULL,
    pushCount INTEGER NOT NULL DEFAULT 0 CHECK (pushCount >= 0),
    pullCount INTEGER NOT NULL DEFAULT 0 CHECK (pullCount >= 0),
    error TEXT,
    nextAttempt TEXT,
    attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    FOREIGN KEY (linkId) REFERENCES sync_links (linkId) ON DELETE CASCADE
  )`)
  database.run(`CREATE TABLE sync_stage_state (
    snapshot TEXT PRIMARY KEY REFERENCES sync_snapshots(id) ON DELETE CASCADE,
    nextCursor INTEGER NOT NULL DEFAULT 0 CHECK(nextCursor >= 0),
    complete INTEGER NOT NULL DEFAULT 0 CHECK(complete IN (0,1))
  ) WITHOUT ROWID`)
  database.run(`CREATE TABLE sync_stage_pages (
    snapshot TEXT NOT NULL REFERENCES sync_snapshots(id) ON DELETE CASCADE,
    cursor INTEGER NOT NULL CHECK(cursor >= 0),
    endCursor INTEGER NOT NULL CHECK(endCursor >= cursor),
    digest TEXT NOT NULL,
    done INTEGER NOT NULL CHECK(done IN (0,1)),
    PRIMARY KEY(snapshot, cursor)
  ) WITHOUT ROWID`)

  database.run(`CREATE TRIGGER sync_days_history_after_insert AFTER INSERT ON sync_days
    WHEN NEW.digest IS NOT NULL AND NEW.snapshot IS NULL
    BEGIN
      INSERT OR IGNORE INTO sync_day_history (workspaceId, originNodeId, day, revision, digest)
      VALUES (NEW.workspaceId, NEW.originNodeId, NEW.day, NEW.revision, NEW.digest);
    END`)
  database.run(`CREATE TRIGGER sync_days_history_after_digest AFTER UPDATE OF digest ON sync_days
    WHEN NEW.digest IS NOT NULL AND NEW.snapshot IS NULL
    BEGIN
      INSERT OR IGNORE INTO sync_day_history (workspaceId, originNodeId, day, revision, digest)
      VALUES (NEW.workspaceId, NEW.originNodeId, NEW.day, NEW.revision, NEW.digest);
    END`)

  database.run("CREATE UNIQUE INDEX sync_links_active ON sync_links (status) WHERE status = 'active'")
  database.run("CREATE INDEX sync_invites_workspace_expiry ON sync_invites (workspaceId, expiresAt)")
  database.run("CREATE INDEX sync_nonces_expiry ON sync_nonces (expiresAt)")
  database.run("CREATE INDEX sync_key_aliases_lookup ON sync_key_aliases (workspaceId, peerId, fingerprint, validFrom, validUntil)")
  database.run("CREATE INDEX sync_days_workspace_day ON sync_days (workspaceId, day, originNodeId)")
  database.run("CREATE UNIQUE INDEX sync_days_active_snapshot ON sync_days (snapshot) WHERE snapshot IS NOT NULL")
  database.run("CREATE INDEX sync_snapshots_day ON sync_snapshots (workspaceId, originNodeId, day, revision)")
  database.run("CREATE INDEX sync_peer_events_range ON sync_peer_events (snapshot, completedAt, eventId)")
  database.run("CREATE INDEX sync_peer_events_event_id ON sync_peer_events (eventId, originNodeId, snapshot)")
  database.run("CREATE INDEX sync_peer_events_mapping ON sync_peer_events (snapshot, mapping)")
  database.run("CREATE INDEX sync_peer_buckets_range ON sync_peer_buckets (localKeyId, hour, model, snapshot)")
  database.run("CREATE INDEX sync_runs_link_started ON sync_runs (linkId, startedAt DESC)")
}

/** Fails closed if a v1 database is missing required objects or has broken sync foreign keys. */
function containsSql(sql: string, fragment: string) {
  return sql.includes(fragment)
}

export function validateSyncSchema(database: Database) {
  if (readSyncSchemaVersion(database) !== syncSchemaVersion) throw new Error("Unsupported or damaged linked servers schema.")

  const tables = new Set(database.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name))
  for (const [table, columns] of Object.entries(requiredColumns)) {
    if (!tables.has(table)) throw new Error("Unsupported or damaged linked servers schema.")
    const actualColumns = new Set(database.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name))
    if (columns.some(column => !actualColumns.has(column))) throw new Error("Unsupported or damaged linked servers schema.")
  }

  for (const index of requiredIndexes) {
    const entry = database.query<{ name: string; unique: number; partial: number }, []>(`PRAGMA index_list(${index.table})`).all().find(row => row.name === index.name)
    if (!entry || entry.unique !== (index.unique ?? 0) || entry.partial !== (index.partial ?? 0)) throw new Error("Unsupported or damaged linked servers schema.")
    const columns = database.query<{ seqno: number; name: string | null }, []>(`PRAGMA index_info(${index.name})`).all().sort((a, b) => a.seqno - b.seqno).map(row => row.name)
    if (columns.length !== index.columns.length || columns.some((column, position) => column !== index.columns[position])) throw new Error("Unsupported or damaged linked servers schema.")
    if (index.sql) {
      const sql = database.query<{ sql: string | null }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(index.name)?.sql
      const normalized = sql?.toLowerCase().replaceAll('"', "").replaceAll("`", "").replace(/\s+/g, " ")
      if (!normalized?.includes(index.sql)) throw new Error("Unsupported or damaged linked servers schema.")
    }
  }

  for (const foreignKey of requiredForeignKeys) {
    const actual = database.query<{ table: string; from: string; to: string; on_delete: string }, []>(`PRAGMA foreign_key_list(${foreignKey.table})`).all()
    if (!actual.some(row => row.from === foreignKey.from && row.table === foreignKey.parent && row.to === foreignKey.to && row.on_delete.toUpperCase() === foreignKey.onDelete)) {
      throw new Error("Unsupported or damaged linked servers schema.")
    }
  }
  for (const table of new Set(requiredForeignKeys.map(key => key.table))) {
    if (database.query(`PRAGMA foreign_key_check(${table})`).all().length) throw new Error("Linked servers contain inconsistent foreign-key references.")
  }

  const triggers = new Map(database.query<{ name: string; sql: string | null }, []>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all()
    .map(row => [row.name, row.sql?.toLowerCase().replaceAll('"', "").replaceAll("`", "").replace(/\s+/g, " ") ?? ""]))
  if (!requiredTriggers.every(trigger => {
    const sql = triggers.get(trigger.name)
    return sql && trigger.fragments.every(fragment => containsSql(sql, fragment))
  })) throw new Error("Unsupported or damaged linked servers schema.")
}

/** New databases get v1 at startup; existing databases must use the stopped-writer migration. */
export function ensureSyncSchema(database: Database, initial: boolean) {
  if (validatedDatabases.has(database)) return
  let foreignKeys = database.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys
  if (foreignKeys !== 1 && !database.inTransaction) {
    database.run("PRAGMA foreign_keys = ON")
    foreignKeys = database.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys
  }
  if (foreignKeys !== 1) throw new Error("Linked servers require SQLite foreign key enforcement.")

  const version = readSyncSchemaVersion(database)
  if (version !== undefined) {
    validateSyncSchema(database)
    validatedDatabases.add(database)
    return
  }

  const documentsExist = database.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rawroute_documents'").get()
  const hasDocuments = documentsExist && database.query("SELECT 1 FROM rawroute_documents LIMIT 1").get()
  if (!initial || !documentsExist || hasDocuments) throw new Error("Linked servers require offline migration: scripts/migrations/linked-servers.ts")

  const install = () => installSyncSchema(database)
  if (database.inTransaction) install()
  else database.transaction(install)()
  validateSyncSchema(database)
  validatedDatabases.add(database)
}

/** Removes one workspace's link and billing contributions, or all linked-server data. */
export function deleteSyncWorkspace(database: Database, workspaceId?: string) {
  const scoped = workspaceId !== undefined
  const args = scoped ? [workspaceId] : []
  const whereWorkspace = scoped ? " WHERE workspaceId = ?" : ""
  const linkIds = scoped ? "SELECT linkId FROM sync_links WHERE workspaceId = ?" : "SELECT linkId FROM sync_links"
  const snapshotIds = scoped ? "SELECT id FROM sync_snapshots WHERE workspaceId = ?" : "SELECT id FROM sync_snapshots"

  database.run(`DELETE FROM sync_invites${whereWorkspace}`, args)
  database.run(`DELETE FROM sync_key_aliases${whereWorkspace}`, args)
  database.run(`DELETE FROM sync_day_history${whereWorkspace}`, args)
  database.run(`DELETE FROM sync_stage_pages WHERE snapshot IN (${snapshotIds})`, args)
  database.run(`DELETE FROM sync_stage_state WHERE snapshot IN (${snapshotIds})`, args)
  database.run(`DELETE FROM sync_peer_events WHERE snapshot IN (${snapshotIds})`, args)
  database.run(`DELETE FROM sync_peer_buckets WHERE snapshot IN (${snapshotIds})`, args)
  database.run(`DELETE FROM sync_days${whereWorkspace}`, args)
  database.run(`DELETE FROM sync_snapshots${whereWorkspace}`, args)
  if (scoped) database.run(`DELETE FROM sync_nonces WHERE linkId IN (${linkIds})`, args)
  else database.run("DELETE FROM sync_nonces")
  database.run(`DELETE FROM sync_runs WHERE linkId IN (${linkIds})`, args)
  database.run(`DELETE FROM sync_links${whereWorkspace}`, args)
}
