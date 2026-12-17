import { afterEach, expect, jest, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { migrateModelOwnedPricing } from "../../packages/gateway-ai/src/server/maintenance/model-owned-pricing"

let directory = ""
afterEach(() => { if (directory) rmSync(directory, { recursive: true, force: true }) })
function fixture() {
  directory = mkdtempSync(join(tmpdir(), "model-owned-"))
  const file = join(directory, "db")
  const db = new Database(file)
  db.run("CREATE TABLE rawroute_documents(path TEXT PRIMARY KEY, collection_path TEXT, document_id TEXT, data TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)")
  db.run("CREATE TABLE ai_service_tier_schema(id INTEGER PRIMARY KEY, version INTEGER)")
  db.run("INSERT INTO ai_service_tier_schema VALUES(1,3)")
  const insert = (collection: string, id: string, value: unknown) => db.run("INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)", [`rawroute_workspaces/w/${collection}/${id}`, `rawroute_workspaces/w/${collection}`, id, JSON.stringify(value)])
  return { file, db, insert }
}
const rates = { inputMicrosPerMillion: 10, outputMicrosPerMillion: 20, cacheReadMicrosPerMillion: 3, cacheCreationMicrosPerMillion: 4 }
const version = { id: "v", groupId: "g", version: 2, effectiveAt: "2020-01-01", createdAt: "2019-01-01", updatedAt: "2019-01-02", ...rates, contextTiers: [{ id: "c", thresholdTokens: 100, ...rates }], serviceTiers: [{ serviceTier: "priority", source: "custom", ...rates, contextTiers: [] }] }
function populate(insert: ReturnType<typeof fixture>["insert"]) {
  insert("providers/p/models", "a", { id: "a", gatewayModelId: "p/a", completedAt: "2020-01-01T00:00:00.000Z" })
  insert("providers/q/models", "b", { id: "b", gatewayModelId: "q/b" })
  insert("modelPricingGroups", "g", { id: "g", memberModelIds: ["a", "b"], canonicalModelId: "vendor/model", canonicalSource: "custom", canonicalModelName: "Name", canonicalProvider: "vendor" })
  insert("modelPricingVersions", "v", version)
  insert("modelPricingVersions", "orphan", { ...version, id: "orphan", groupId: "deleted" })
  insert("usageEvents", "e", { id: "e", providerModelId: "a", gatewayModelId: "p/a", completedAt: "2020-01-01T00:00:00.000Z", costMicros: 123, pricingGroupId: "g", pricingVersionId: "v" })
  insert("modelPricingJobs", "j", { id: "j", groupId: "g", versionId: "v", status: "running", processedEvents: 1 })
  insert("modelPricingJobs", "old", { id: "old", groupId: "deleted", versionId: "orphan", status: "completed" })
}

test("preview and verified transactional apply copy exact schedules and freeze jobs without rewriting history", () => {
  const { file, db, insert } = fixture(); populate(insert); db.close()
  const before = readFileSync(file)
  const preview = migrateModelOwnedPricing(file)
  expect(preview).toMatchObject({ required: true, changedDocuments: 7, historyOnlyVersions: ["w/orphan"], frozenJobs: ["w/j"] })
  expect(readFileSync(file)).toEqual(before)
  expect(() => migrateModelOwnedPricing(file, { apply: true })).toThrow("Stop all writers")
  const backup = join(directory, "backup")
  expect(migrateModelOwnedPricing(file, { apply: true, writersStopped: true, backup })).toMatchObject({ applied: true, required: false })
  const result = new Database(file, { readonly: true }); const copy = new Database(backup, { readonly: true })
  const rows = result.query<{ collection_path: string; document_id: string; data: string }, []>("SELECT collection_path,document_id,data FROM rawroute_documents").all()
  const get = (id: string) => JSON.parse(rows.find(row => row.document_id === id)!.data)
  const versions = rows.filter(row => row.collection_path.endsWith("/modelOwnedPricingVersions")).map(row => JSON.parse(row.data))
  expect(versions).toHaveLength(2)
  for (const entry of versions) { const { id, modelId, ...rest } = entry; expect(id).toHaveLength(64); expect(["a", "b"]).toContain(modelId); const expected: Record<string, unknown> = { ...version }; delete expected.id; delete expected.groupId; expect(rest).toEqual(expected) }
  expect(get("a").catalogReference).toEqual({ id: "vendor/model", source: "custom", name: "Name", provider: "vendor" })
  expect(get("e")).toEqual({ id: "e", providerModelId: "a", gatewayModelId: "p/a", completedAt: "2020-01-01T00:00:00.000Z", costMicros: 123, pricingGroupId: "g", pricingVersionId: "v" })
  const manifest = JSON.parse(rows.find(row => row.collection_path.endsWith("/modelPricingJobManifests") && row.document_id === "j")!.data)
  expect(manifest.frozenTargets).toEqual([{ eventId: "e", modelId: "a" }])
  expect(manifest.frozenVersions).toHaveLength(2)
  expect(get("old")).toEqual({ id: "old", groupId: "deleted", versionId: "orphan", status: "completed" })
  expect(copy.query("SELECT name FROM sqlite_master WHERE name='ai_model_owned_pricing_schema'").get()).toBeNull()
  result.close(); copy.close()
  expect(migrateModelOwnedPricing(file)).toEqual({ applied: false, required: false })
})

test.each(["duplicate", "missing", "conflict", "orphan", "job", "event", "prerequisite"])("refuses %s before mutation", reason => {
  const { file, db, insert } = fixture(); populate(insert)
  if (reason === "duplicate") insert("providers/q/models", "a", { id: "a" })
  if (reason === "missing") db.run("DELETE FROM rawroute_documents WHERE path LIKE '%/models/b'")
  if (reason === "conflict") insert("modelPricingGroups", "h", { id: "h", memberModelIds: ["a"] })
  if (reason === "orphan") db.run("UPDATE rawroute_documents SET data=json_set(data,'$.memberModelIds',json('[]')) WHERE document_id='g'")
  if (reason === "job") db.run("UPDATE rawroute_documents SET data=json_set(data,'$.versionId','missing') WHERE document_id='j'")
  if (reason === "event") insert("usageEvents", "ambiguous", { id: "ambiguous", providerModelId: "b", gatewayModelId: "p/a", completedAt: "2020-01-01T00:00:00.000Z" })
  if (reason === "prerequisite") db.run("UPDATE ai_service_tier_schema SET version=2")
  db.close(); const before = readFileSync(file)
  expect(() => migrateModelOwnedPricing(file, { apply: true, writersStopped: true })).toThrow()
  expect(readFileSync(file)).toEqual(before)
})

test("job targets use the exact SQLite time window and stay within the workspace", () => {
  const { file, db, insert } = fixture(); populate(insert)
  const event = (completedAt?: string) => ({ providerModelId: "a", gatewayModelId: "p/a", ...(completedAt ? { completedAt } : {}) })
  insert("usageEvents", "before", event("1999-12-31T23:59:59.999Z"))
  insert("usageEvents", "lower", event("2000-01-01T00:00:00.000Z"))
  insert("usageEvents", "missing", event())
  insert("usageEvents", "future", event("9999-01-01T00:00:00.000Z"))
  insert("providers/r/models", "c", { id: "c", gatewayModelId: "r/c" })
  insert("usageEvents", "other-owner", { providerModelId: "c", gatewayModelId: "r/c", completedAt: "2020-01-01T00:00:00.000Z" })
  db.run("INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)", ["rawroute_workspaces/other/usageEvents/foreign", "rawroute_workspaces/other/usageEvents", "foreign", JSON.stringify(event("2020-01-01T00:00:00.000Z"))])
  db.close()
  const cutoff = "2025-01-01T00:00:00.000Z"
  jest.setSystemTime(new Date(cutoff))
  try {
    const writable = new Database(file)
    const add = (id: string, at: string) => writable.run("INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)", [`rawroute_workspaces/w/usageEvents/${id}`, "rawroute_workspaces/w/usageEvents", id, JSON.stringify(event(at))])
    add("last", "2024-12-31T23:59:59.999Z"); add("cutoff", cutoff); writable.close()
    migrateModelOwnedPricing(file, { apply: true, writersStopped: true })
  } finally { jest.setSystemTime() }
  const result = new Database(file, { readonly: true })
  const job = JSON.parse(result.query<{ data: string }, []>("SELECT data FROM rawroute_documents WHERE document_id='j' AND collection_path LIKE '%/modelPricingJobManifests'").get()!.data)
  expect(job.frozenCutoff).toBe(cutoff)
  expect(job.frozenTargets.map((target: { eventId: string }) => target.eventId).sort()).toEqual(["e", "last", "lower"])
  result.close()
})

test("pending jobs refuse an identity-less exact route that is also a sibling suffix before backup or mutation", () => {
  const { file, db, insert } = fixture(); populate(insert)
  insert("providers/r/models", "exact", { id: "exact", gatewayModelId: "a" })
  db.run("UPDATE rawroute_documents SET data=json_set(data,'$.memberModelIds',json('[\"exact\"]')) WHERE document_id='g'")
  db.run("DELETE FROM rawroute_documents WHERE document_id='e' AND collection_path LIKE '%/usageEvents'")
  insert("usageEvents", "ambiguous", { id: "ambiguous", gatewayModelId: "a", completedAt: "2020-01-01T00:00:00.000Z" })
  db.close()
  const before = readFileSync(file)
  const backup = join(directory, "backup")
  expect(() => migrateModelOwnedPricing(file)).toThrow("w/j/ambiguous; resolve conflicting or ambiguous model ownership")
  expect(() => migrateModelOwnedPricing(file, { apply: true, writersStopped: true, backup })).toThrow("w/j/ambiguous")
  expect(readFileSync(file)).toEqual(before)
  expect(existsSync(backup)).toBe(false)
})

test("pending jobs accept direct ownership despite a suffix collision and unique identity-less routes", () => {
  const { file, db, insert } = fixture(); populate(insert)
  insert("providers/r/models", "exact", { id: "exact", gatewayModelId: "a" })
  db.run("UPDATE rawroute_documents SET data=json_set(data,'$.memberModelIds',json('[\"exact\",\"b\"]')) WHERE document_id='g'")
  db.run("DELETE FROM rawroute_documents WHERE document_id='e' AND collection_path LIKE '%/usageEvents'")
  insert("usageEvents", "direct", { id: "direct", providerModelId: "exact", gatewayModelId: "a", completedAt: "2020-01-01T00:00:00.000Z" })
  insert("usageEvents", "unique", { id: "unique", gatewayModelId: "q/b", completedAt: "2020-01-01T00:00:00.000Z" })
  db.close()
  migrateModelOwnedPricing(file, { apply: true, writersStopped: true })
  const result = new Database(file, { readonly: true })
  const manifest = JSON.parse(result.query<{ data: string }, []>("SELECT data FROM rawroute_documents WHERE document_id='j' AND collection_path LIKE '%/modelPricingJobManifests'").get()!.data)
  expect(manifest.frozenTargets).toEqual([{ eventId: "direct", modelId: "exact" }, { eventId: "unique", modelId: "b" }])
  result.close()
})

test("offline ownership evidence excludes ambiguous, conflicting and shared-consumer history without rewriting events", () => {
  const { file, db, insert } = fixture(); populate(insert)
  insert("providers/r/models", "c", { id: "c", gatewayModelId: "r/same" })
  insert("providers/q/models", "d", { id: "d", gatewayModelId: "q/same" })
  const history = { gatewayModelId: "p/a", pricingGroupId: "g", pricingVersionId: "v", costMicros: 77 }
  insert("usageEvents", "identified", history)
  insert("usageEvents", "suffix", { ...history, gatewayModelId: "a" })
  insert("usageEvents", "ambiguous", { ...history, gatewayModelId: "same" })
  insert("usageEvents", "conflict", { ...history, pricingGroupId: "other" })
  insert("usageEvents", "consumer", { ...history, sharedUsage: { role: "consumer" } })
  const before = db.query("SELECT path,data FROM rawroute_documents WHERE collection_path LIKE '%/usageEvents' ORDER BY path").all()
  db.close()
  // Remove the pending job so its stricter legacy-job ambiguity rules do not apply.
  const writable = new Database(file); writable.run("DELETE FROM rawroute_documents WHERE document_id='j' AND collection_path LIKE '%/modelPricingJobs'"); writable.close()
  migrateModelOwnedPricing(file, { apply: true, writersStopped: true })
  const result = new Database(file, { readonly: true })
  expect(result.query("SELECT path,data FROM rawroute_documents WHERE collection_path LIKE '%/usageEvents' ORDER BY path").all()).toEqual(before)
  const evidence = result.query<{ document_id: string; data: string }, []>("SELECT document_id,data FROM rawroute_documents WHERE collection_path LIKE '%/modelPricingEventOwnership' ORDER BY document_id").all()
  expect(evidence.map(row => row.document_id)).toEqual(["ambiguous", "conflict", "e", "identified", "suffix"])
  expect(evidence.map(row => JSON.parse(row.data))).toEqual([{ pricingGroupId: "g", pricingVersionId: "v" }, { pricingGroupId: "other", pricingVersionId: "v" }, { pricingGroupId: "g", pricingVersionId: "v" }, { modelId: "a", pricingGroupId: "g", pricingVersionId: "v" }, { modelId: "a", pricingGroupId: "g", pricingVersionId: "v" }])
  result.close()
})

test("failed apply rolls back all document writes and marker", () => {
  const { file, db, insert } = fixture(); populate(insert)
  db.run("CREATE TRIGGER refuse_version BEFORE INSERT ON rawroute_documents WHEN NEW.collection_path LIKE '%/modelOwnedPricingVersions' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END")
  const rows = db.query("SELECT path,data FROM rawroute_documents ORDER BY path").all(); db.close()
  expect(() => migrateModelOwnedPricing(file, { apply: true, writersStopped: true })).toThrow("fixture failure")
  const result = new Database(file, { readonly: true })
  expect(result.query("SELECT path,data FROM rawroute_documents ORDER BY path").all()).toEqual(rows)
  expect(result.query("SELECT name FROM sqlite_master WHERE name='ai_model_owned_pricing_schema'").get()).toBeNull()
  result.close()
  expect(new Database(`${file}.before-model-owned-pricing`, { readonly: true }).close()).toBeUndefined()
})

test("migrated model-owned pricing respects version and tier boundaries and edits stay scoped to one model", async () => {
  directory = mkdtempSync(join(tmpdir(), "model-owned-runtime-"))
  const file = join(directory, "db")
  const program = `
    import { Database } from 'bun:sqlite';
    import { initializeAiPersistence } from './packages/gateway-ai/src/server/local-db.ts';
    import { ensureLocalDatabase, closeLocalDatabase } from './packages/platform/src/server/database.ts';
    import { runInWorkspace } from './packages/platform/src/server/workspace-context.ts';
    import { getModelOwnedPricingAt, saveModelPricingVersion } from './packages/gateway-ai/src/server/model-pricing.ts';
    import { calculateCostMicros, normalizeUsageMetrics } from './packages/gateway-ai/src/server/usage-metrics.ts';
    import { migrateModelOwnedPricing } from './packages/gateway-ai/src/server/maintenance/model-owned-pricing.ts';
    initializeAiPersistence(); await ensureLocalDatabase(); await closeLocalDatabase();
    const db = new Database(process.env.SQLITE_PATH);
    db.run('DROP TABLE ai_model_owned_pricing_schema');
    const put = (collection, id, data) => db.run('INSERT INTO rawroute_documents(path,collection_path,document_id,data) VALUES(?,?,?,?)', [\`rawroute_workspaces/w/\${collection}/\${id}\`, \`rawroute_workspaces/w/\${collection}\`, id, JSON.stringify(data)]);
    for (const [id, model] of [['p','a'],['q','b']]) {
      put('providers', id, { id, name:id, prefix:id, modelCount:1 });
      put(\`providers/\${id}/models\`, model, { id:model, providerId:id, gatewayModelId:\`\${id}/\${model}\`, upstreamModel:model, name:model, enabled:true, createdAt:'2020-01-01' });
    }
    put('modelPricingGroups','g',{id:'g',name:'Group',kind:'custom',memberModelIds:['a','b'],excludedModelIds:[]});
    const rates = n => ({inputMicrosPerMillion:n,outputMicrosPerMillion:n*2,cacheReadMicrosPerMillion:n,cacheCreationMicrosPerMillion:n});
    for (const [id, version, effectiveAt, n] of [['v1',1,'2020-01-01T00:00:00.000Z',1000000],['v2',2,'2021-01-01T00:00:00.000Z',2000000]]) {
      put('modelPricingVersions',id,{id,groupId:'g',version,effectiveAt,createdAt:effectiveAt,updatedAt:effectiveAt,...rates(n),contextTiers:[{id:'long',thresholdTokens:100,...rates(n*3)}],serviceTiers:[{serviceTier:'priority',source:'custom',...rates(n*4),contextTiers:[{id:'long',thresholdTokens:100,...rates(n*5)}]}]});
    }
    db.close(); migrateModelOwnedPricing(process.env.SQLITE_PATH,{apply:true,writersStopped:true});
    await runInWorkspace({id:'w'}, async () => {
      const results=[];
      for (const model of [{gatewayModelId:'p/a',providerModelId:'a'},{gatewayModelId:'q/b',providerModelId:'b'}]) {
        for (const at of ['2019-12-31T23:59:59.999Z','2020-01-01T00:00:00.000Z','2020-12-31T23:59:59.999Z','2021-01-01T00:00:00.000Z']) {
          const owned=await getModelOwnedPricingAt(model,new Date(at));
          for (const input of [99,100]) for (const tier of ['default','priority']) {
            const usage=normalizeUsageMetrics({input,output:20,cached:0,cacheCreation:0});
            results.push({at,model:model.providerModelId,input,tier,owned:calculateCostMicros(usage,owned,{effectiveServiceTier:tier})});
          }
        }
      }
      const oldB=await getModelOwnedPricingAt({gatewayModelId:'q/b',providerModelId:'b'});
      await saveModelPricingVersion({modelId:'a',rates:rates(9000000),contextTiers:[],serviceTiers:[]});
      const newA=await getModelOwnedPricingAt({gatewayModelId:'p/a',providerModelId:'a'});
      const newB=await getModelOwnedPricingAt({gatewayModelId:'q/b',providerModelId:'b'});
      console.log(JSON.stringify({results,oldB,newA,newB}));
    }); await closeLocalDatabase();
  `
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", program], { env: { ...process.env, NODE_ENV: "test", STORAGE_BACKEND: "sqlite", SQLITE_PATH: file }, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" })
  const result = JSON.parse(stdout)
  expect(result.results).toHaveLength(32)
  const ownedCost = (at: string, input: number, tier: string) => result.results.find((row: { at: string; model: string; input: number; tier: string }) => row.model === "a" && row.at === at && row.input === input && row.tier === tier).owned
  expect(ownedCost("2019-12-31T23:59:59.999Z", 99, "default").costMicros).toBe(0)
  expect(ownedCost("2020-01-01T00:00:00.000Z", 99, "default").costMicros).toBe(139)
  expect(ownedCost("2020-01-01T00:00:00.000Z", 100, "priority")).toMatchObject({ costMicros: 700, pricingContextTier: "context-100", pricingServiceTier: "priority" })
  expect(ownedCost("2020-12-31T23:59:59.999Z", 100, "priority").costMicros).toBe(700)
  expect(ownedCost("2021-01-01T00:00:00.000Z", 100, "priority").costMicros).toBe(1400)
  for (const row of result.results) {
    const sibling = result.results.find((entry: { at: string; model: string; input: number; tier: string }) => entry.model === "b" && entry.at === row.at && entry.input === row.input && entry.tier === row.tier)
    expect(row.owned).toEqual(sibling.owned)
  }
  expect(result.newA.inputMicrosPerMillion).toBe(9000000)
  expect(result.newB).toEqual(result.oldB)
})
