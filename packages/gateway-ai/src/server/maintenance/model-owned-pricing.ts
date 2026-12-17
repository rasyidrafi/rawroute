import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { chmodSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import { collectionPrefix } from "@rawroute/platform/server/storage-config"
import { hasServiceTierSchema } from "../service-tier-schema"

type Row = { path: string; collection_path: string; document_id: string; data: string }
type Write = Omit<Row, "data"> & { data: string }
type Model = { id: string; gatewayModelId: string; catalogReference?: Record<string, unknown> }
type ModelPricingGroup = { id: string; memberModelIds: string[]; canonicalModelId?: string; canonicalSource?: string; canonicalModelName?: string; canonicalProvider?: string }
type ModelPricingVersion = { id: string; groupId: string; serviceTiers?: unknown[]; [key: string]: unknown }
type PricingJob = { id: string; groupId: string; versionId: string; status: string; totalEvents: number; processedEvents: number; repricingCheckpoint?: number; [key: string]: unknown }
type UsageEvent = { gatewayModelId: string; providerModelId?: string; pricingModelId?: string; pricingGroupId?: string; pricingVersionId?: string; sharedUsage?: { role: string } }
export type ModelOwnedPricingOptions = { apply?: boolean; writersStopped?: boolean; backup?: string }

function marker(database: Database) {
  const table = database.query("SELECT name FROM sqlite_master WHERE type='table' AND name='ai_model_owned_pricing_schema'").get()
  if (!table) return false
  if (database.query<{ version: number }, []>("SELECT version FROM ai_model_owned_pricing_schema WHERE id=1").get()?.version !== 1) throw new Error("Unsupported model-owned pricing schema version")
  return true
}

function plan(rows: Row[], prefix: string, cutoff: string, eligibleEvents: Set<string>) {
  const writes: Write[] = []
  const historyOnlyVersions: string[] = []
  const frozenJobs: string[] = []
  const root = `${prefix}_workspaces/`
  const workspaces = new Set(rows.filter(row => row.collection_path.startsWith(root)).map(row => row.collection_path.slice(root.length).split("/")[0]!))
  const put = (row: Omit<Row, "data">, value: unknown) => writes.push({ ...row, data: JSON.stringify(value) })
  for (const workspace of workspaces) {
    const base = `${root}${workspace}`
    const inCollection = (name: string) => rows.filter(row => row.collection_path === `${base}/${name}`)
    const modelRows = rows.filter(row => row.collection_path.startsWith(`${base}/providers/`) && /^providers\/[^/]+\/models$/.test(row.collection_path.slice(base.length + 1)))
    const models = new Map<string, { row: Row; model: Model }>()
    for (const row of modelRows) {
      if (models.has(row.document_id)) throw new Error(`Duplicate model document ID in workspace ${workspace}: ${row.document_id}`)
      models.set(row.document_id, { row, model: { ...JSON.parse(row.data), id: row.document_id } as Model })
    }
    const groups = new Map(inCollection("modelPricingGroups").map(row => [row.document_id, { ...JSON.parse(row.data), id: row.document_id } as ModelPricingGroup]))
    const versions = inCollection("modelPricingVersions").map(row => ({ ...JSON.parse(row.data), id: row.document_id } as ModelPricingVersion))
    const byGroup = new Map<string, ModelPricingVersion[]>()
    for (const version of versions) {
      if (!groups.has(version.groupId)) { historyOnlyVersions.push(`${workspace}/${version.id}`); continue }
      const entries = byGroup.get(version.groupId) || []
      entries.push(version); byGroup.set(version.groupId, entries)
    }
    const owners = new Map<string, string>()
    const mappedVersions = new Map<string, string>()
    for (const group of groups.values()) {
      const schedule = byGroup.get(group.id) || []
      const configured = schedule.length > 0 || Boolean(group.canonicalModelId || group.canonicalSource || group.canonicalProvider || group.canonicalModelName)
      if (!Array.isArray(group.memberModelIds)) throw new Error(`Invalid group membership: ${workspace}/${group.id}`)
      if (configured && !group.memberModelIds.length) throw new Error(`Active pricing group has no members: ${workspace}/${group.id}`)
      if (Boolean(group.canonicalModelId) !== Boolean(group.canonicalSource) || (group.canonicalSource && group.canonicalSource !== "models.dev" && group.canonicalSource !== "custom") || (!group.canonicalModelId && (group.canonicalProvider || group.canonicalModelName))) throw new Error(`Invalid catalog link: ${workspace}/${group.id}`)
      for (const modelId of group.memberModelIds) {
        const member = models.get(modelId)
        if (!member) throw new Error(`Group member not found: ${workspace}/${group.id}/${modelId}`)
        if (owners.has(modelId)) throw new Error(`Conflicting group membership: ${workspace}/${modelId}`)
        owners.set(modelId, group.id)
        if (group.canonicalModelId && group.canonicalSource) {
          const reference = { id: group.canonicalModelId, source: group.canonicalSource, ...(group.canonicalModelName ? { name: group.canonicalModelName } : {}), ...(group.canonicalProvider ? { provider: group.canonicalProvider } : {}) }
          if (member.model.catalogReference && JSON.stringify(member.model.catalogReference) !== JSON.stringify(reference)) throw new Error(`Conflicting model catalog link: ${workspace}/${modelId}`)
          if (!member.model.catalogReference) put(member.row, { ...JSON.parse(member.row.data), catalogReference: reference })
        }
        for (const version of schedule) {
          const id = createHash("sha256").update(JSON.stringify([workspace, modelId, version.id])).digest("hex")
          const data: Record<string, unknown> = { ...version, id, modelId, serviceTiers: version.serviceTiers || [] }
          delete data.groupId
          const collection = `${base}/modelOwnedPricingVersions`
          put({ path: `${collection}/${id}`, collection_path: collection, document_id: id }, data)
          mappedVersions.set(JSON.stringify([modelId, version.id]), id)
        }
      }
    }
    if (["modelOwnedPricingVersions", "modelPricingEventOwnership", "modelPricingJobManifests"].some(name => inCollection(name).length)) throw new Error(`Existing model-owned pricing before conversion: ${workspace}`)
    // Freeze only identities independently proven by unique legacy model routes.
    // Conflicting or ambiguous history remains untouched and cannot be selected.
    const gatewayOwners = new Map<string, string[]>()
    const suffixOwners = new Map<string, string[]>()
    for (const { model } of models.values()) {
      const ids = gatewayOwners.get(model.gatewayModelId) || []
      ids.push(model.id)
      gatewayOwners.set(model.gatewayModelId, ids)
      const suffix = model.gatewayModelId.split("/").at(-1)!
      const suffixIds = suffixOwners.get(suffix) || []
      suffixIds.push(model.id)
      suffixOwners.set(suffix, suffixIds)
    }
    const routeCandidates = (gatewayModelId: string) => [...new Set([...(gatewayOwners.get(gatewayModelId) || []), ...(suffixOwners.get(gatewayModelId) || [])])]
    for (const eventRow of inCollection("usageEvents")) {
      const event = JSON.parse(eventRow.data) as UsageEvent
      if (event.sharedUsage?.role === "consumer") continue
      const collection = `${base}/modelPricingEventOwnership`
      let modelId: string | undefined
      if (!event.providerModelId && !event.pricingModelId) {
        const candidates = routeCandidates(event.gatewayModelId)
        const candidate = candidates.length === 1 ? candidates[0] : undefined
        const groupId = candidate && owners.get(candidate)
        if (candidate && (!event.pricingGroupId || event.pricingGroupId === groupId) && (!event.pricingVersionId || versions.some(version => version.id === event.pricingVersionId && version.groupId === groupId))) modelId = candidate
      }
      if (modelId || event.pricingGroupId || event.pricingVersionId) put({ path: `${collection}/${eventRow.document_id}`, collection_path: collection, document_id: eventRow.document_id }, { ...(modelId ? { modelId } : {}), ...(event.pricingGroupId ? { pricingGroupId: event.pricingGroupId } : {}), ...(event.pricingVersionId ? { pricingVersionId: event.pricingVersionId } : {}) })
    }
    for (const row of inCollection("modelPricingJobs")) {
      const job = JSON.parse(row.data) as PricingJob
      if (job.status !== "queued" && job.status !== "running") continue
      const group = groups.get(job.groupId)
      if (!group || !group.memberModelIds.length || !versions.some(version => version.id === job.versionId && version.groupId === group.id)) throw new Error(`Unresolvable pricing job: ${workspace}/${row.document_id}`)
      const members = group.memberModelIds.map(id => models.get(id)!)
      const memberIds = new Set(group.memberModelIds)
      const versionIds = members.map(({ model }) => ({ modelId: model.id, versionId: mappedVersions.get(JSON.stringify([model.id, job.versionId]))! }))
      const targets: { eventId: string; modelId: string }[] = []
      for (const eventRow of inCollection("usageEvents").filter(event => eligibleEvents.has(event.path))) {
        const event = JSON.parse(eventRow.data) as UsageEvent
        const candidates = routeCandidates(event.gatewayModelId)
        const directIds = [...new Set([event.providerModelId, event.pricingModelId].filter((id): id is string => Boolean(id)))]
        const intended = directIds.some(id => memberIds.has(id)) || candidates.some(id => memberIds.has(id))
        if (!intended) continue
        const exact = gatewayOwners.get(event.gatewayModelId) || []
        const owner = directIds.length === 1 ? directIds[0] : directIds.length === 0 && candidates.length === 1 ? candidates[0] : undefined
        if (!owner || !memberIds.has(owner) || (directIds.length && exact.some(id => id !== owner))) throw new Error(`Unresolvable pricing job event: ${workspace}/${row.document_id}/${eventRow.document_id}; resolve conflicting or ambiguous model ownership before migration.`)
        targets.push({ eventId: eventRow.document_id, modelId: owner })
      }
      const collection = `${base}/modelPricingJobManifests`
      put({ path: `${collection}/${row.document_id}`, collection_path: collection, document_id: row.document_id }, { kind: "migrated", frozenCutoff: cutoff, frozenTargets: targets, frozenVersions: versionIds })
      put(row, { ...job, totalEvents: targets.length, processedEvents: 0, repricingCheckpoint: 0 })
      frozenJobs.push(`${workspace}/${row.document_id}`)
    }
  }
  return { writes, historyOnlyVersions, frozenJobs }
}

/** Offline only. Preview validates the entire database before apply creates a verified backup. */
export function migrateModelOwnedPricing(file: string, options: ModelOwnedPricingOptions = {}) {
  if (!file || !existsSync(file)) throw new Error("An explicit existing --sqlite path is required")
  if (options.apply && !options.writersStopped) throw new Error("Stop all writers and pass --writers-stopped before --apply")
  const database = new Database(file, options.apply ? { readwrite: true } : { readonly: true })
  try {
    if (!hasServiceTierSchema(database)) throw new Error("Run service-tier-pricing offline migration first")
    if (marker(database)) return { applied: false, required: false }
    if (options.apply) { database.run("PRAGMA busy_timeout = 0"); database.run("PRAGMA locking_mode = EXCLUSIVE"); database.run("BEGIN EXCLUSIVE"); database.run("COMMIT") }
    const rows = database.query<Row, []>("SELECT path, collection_path, document_id, data FROM rawroute_documents ORDER BY path").all()
    // Match SQLite listUsageEvents: its lower bound is inclusive and its upper
    // bound is the execution time, exclusive. Freeze that window at planning.
    const cutoff = new Date().toISOString()
    const eligibleEvents = new Set(database.query<{ path: string }, [string, string]>("SELECT path FROM rawroute_documents WHERE substr(collection_path, -12) = '/usageEvents' AND json_extract(data, '$.completedAt') >= ? AND json_extract(data, '$.completedAt') < ?").all("2000-01-01T00:00:00.000Z", cutoff).map(row => row.path))
    const planned = plan(rows, collectionPrefix(database), cutoff, eligibleEvents)
    const report = { applied: false, required: true, changedDocuments: planned.writes.length, historyOnlyVersions: planned.historyOnlyVersions, frozenJobs: planned.frozenJobs }
    if (!options.apply) return report
    const backup = resolve(options.backup || `${file}.before-model-owned-pricing`)
    if (backup === resolve(file) || existsSync(backup)) throw new Error("Refusing to overwrite source or backup")
    const digest = (value: Row[]) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
    database.run("VACUUM INTO ?", [backup]); chmodSync(backup, 0o600)
    const copy = new Database(backup, { readonly: true })
    try {
      if (copy.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check !== "ok" || digest(copy.query<Row, []>("SELECT path, collection_path, document_id, data FROM rawroute_documents ORDER BY path").all()) !== digest(rows)) throw new Error("Backup validation failed")
    } finally { copy.close() }
    database.transaction(() => {
      const existing = new Set(rows.map(row => row.path))
      for (const row of planned.writes) {
        if (existing.has(row.path)) database.run("UPDATE rawroute_documents SET data = ?, updated_at = CURRENT_TIMESTAMP WHERE path = ?", [row.data, row.path])
        else database.run("INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)", [row.path, row.collection_path, row.document_id, row.data])
      }
      database.run("CREATE TABLE ai_model_owned_pricing_schema(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL)")
      database.run("INSERT INTO ai_model_owned_pricing_schema VALUES(1,1)")
    }).exclusive()
    return { ...report, applied: true, required: false, backup }
  } finally { database.close() }
}
