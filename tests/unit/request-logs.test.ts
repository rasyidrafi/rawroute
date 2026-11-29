import { afterAll, expect, test } from "bun:test"
import { closeLocalDatabase, getDatabase, getSqliteDatabase } from "../../packages/platform/src/server/database"
import { initializeAiPersistence, queryLocalRequestLogs } from "../../packages/gateway-ai/src/server/local-db"

import { listRequestLogs, recordUsageEvent } from "../../packages/gateway-ai/src/server/analytics"
import { parseRequestLogQuery, requestLogCursor, requestLogLatest, selectRequestLogGroups, type RequestLogQuery } from "../../packages/gateway-ai/src/server/request-logs"
import { groupRequestLogEvents, requestLogKeyLabel } from "../../packages/gateway-ai/src/contracts/request-logs"
import { runInWorkspace } from "../../packages/platform/src/server/workspace-context"
import type { UsageEvent } from "../../packages/gateway-ai/src/contracts/domain"
import { GET } from "../../packages/gateway-ai/src/server/routes/api/admin/request-logs/index"
import type { RequestLogsPage } from "../../packages/gateway-ai/src/contracts/request-logs"
import { createApiKey, deleteApiKey, upsertAlias, upsertCombo, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import { syncModelPricingGroups, updatePricingGroup } from "../../packages/gateway-ai/src/server/model-pricing"

initializeAiPersistence()
process.env.SQLITE_PATH = ":memory:"
afterAll(closeLocalDatabase)
const query = { from: "2026-10-14T00:00:00.000Z", to: "2026-10-16T00:00:00.000Z", status: "all", model: "", key: "" } satisfies RequestLogQuery
const event = (id: string, changes: Partial<UsageEvent> = {}): UsageEvent => ({ id, gatewayKeyId: "key", gatewayModelId: "model", protocol: "openai-chat", startedAt: query.from, completedAt: "2026-10-15T12:00:00.000Z", status: 200, durationMs: 10, inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 5, costMicros: 10, pricingConfidence: "exact", usageAvailable: true, ...changes })

test("request key labels use public names without exposing internal IDs", () => {
  expect(requestLogKeyLabel({ keyName: "Visible key" })).toBe("Visible key")
  expect(requestLogKeyLabel({ keyName: " ", gatewayKeyId: "deleted-key" })).toBe("Unknown key · deleted-")
  expect(requestLogKeyLabel({ keyName: null })).toBe("Unknown key")
  expect(requestLogKeyLabel({ keyName: "Visible key", sharedUsage: { shareId: "s", role: "owner", peerWorkspaceId: "peer", peerWorkspaceName: "Peer", sourceGatewayModelId: "model" } })).toBe("Shared usage · Peer")
})

test("SQLite and memory paginate whole chains and filter final outcomes without hiding failed attempts", async () => {
  const collection = getSqliteDatabase().collection("history/chains/usageEvents")
  const events = Array.from({ length: 30 }, (_, index) => {
    const requestId = `request-${String(index).padStart(2, "0")}`
    return [
      event(`${requestId}-main`, { requestId, requestedModel: "client-combo", attemptIndex: 0, requestFinal: false, status: 400, gatewayModelId: "primary" }),
      event(`${requestId}-fallback`, { requestId, requestedModel: "client-combo", attemptIndex: 1, requestFinal: true, status: index === 29 ? 503 : 200, gatewayModelId: "fallback" }),
    ]
  }).flat()
  for (const row of events) await collection.doc(row.id).set(row)
  for (const selected of [query, { ...query, status: "recovered" as const }, { ...query, status: "failed" as const }, { ...query, model: "primary" }, { ...query, model: "client-combo" }]) {
    const sql = await queryLocalRequestLogs(collection.path, selected)
    expect(sql).toEqual(selectRequestLogGroups(events, selected))
    expect(groupRequestLogEvents(sql).every(attempts => attempts.length === 2 && attempts[0]!.attemptIndex === 0)).toBe(true)
  }
  const first = groupRequestLogEvents(await queryLocalRequestLogs(collection.path, query))
  expect(first).toHaveLength(26)
  const last = requestLogLatest(first[24]!)
  const next = await queryLocalRequestLogs(collection.path, { ...query, after: { at: last.completedAt, id: last.id } })
  expect(groupRequestLogEvents(next)).toHaveLength(5)
  expect(new Set([...first.slice(0, 25).flat(), ...next].map(row => row.id)).size).toBe(60)
})

test("groups cross the lower date bound but not the frozen upper bound, and never cross keys", async () => {
  const collection = getSqliteDatabase().collection("history/chain-bounds/usageEvents")
  const events = [
    event("main", { requestId: "chain", attemptIndex: 0, requestFinal: false, status: 400, completedAt: "2026-10-13T23:59:59.000Z" }),
    event("fallback", { requestId: "chain", attemptIndex: 1, requestFinal: true }),
    event("another-key", { requestId: "chain", gatewayKeyId: "other-key", attemptIndex: 0, requestFinal: true }),
    event("pending", { requestId: "inflight", attemptIndex: 0, requestFinal: false, status: 500 }),
    event("future", { requestId: "inflight", attemptIndex: 1, requestFinal: true, completedAt: query.to }),
    event("historical-a", { status: 400 }), event("historical-b"),
  ]
  for (const row of events) await collection.doc(row.id).set(row)
  for (const status of ["all", "failed", "success", "recovered", "incomplete"] as const) {
    expect(await queryLocalRequestLogs(collection.path, { ...query, status })).toEqual(selectRequestLogGroups(events, { ...query, status }))
  }
  const recovered = await queryLocalRequestLogs(collection.path, { ...query, status: "recovered" })
  expect(recovered.map(row => row.id)).toEqual(["main", "fallback"])
  expect((await queryLocalRequestLogs(collection.path, { ...query, status: "incomplete" })).map(row => row.id)).toEqual(["pending"])
  expect(groupRequestLogEvents(await queryLocalRequestLogs(collection.path, query))).toHaveLength(5)
})

test("request ordering and cursors use the latest timestamp even when the final attempt finishes earlier", async () => {
  const collection = getSqliteDatabase().collection("history/out-of-order-chains/usageEvents")
  const events = [
    event("latest-a", { requestId: "out-of-order", attemptIndex: 0, requestFinal: false, status: 400, gatewayModelId: "primary" }),
    event("latest-b", { requestId: "out-of-order", attemptIndex: 1, requestFinal: false, status: 400 }),
    event("final-earlier", { requestId: "out-of-order", attemptIndex: 2, requestFinal: true, completedAt: "2026-10-15T11:00:00.000Z" }),
    event("between", { completedAt: "2026-10-15T11:30:00.000Z" }),
    event("other-key", { requestId: "out-of-order", gatewayKeyId: "other", attemptIndex: 0, requestFinal: false }),
  ]
  for (const row of events) await collection.doc(row.id).set(row)
  for (const selected of [query, { ...query, status: "recovered" as const }, { ...query, model: "primary" }, { ...query, after: { at: events[0]!.completedAt, id: "latest-a" } }]) {
    expect(await queryLocalRequestLogs(collection.path, selected)).toEqual(selectRequestLogGroups(events, selected))
  }
  const groups = groupRequestLogEvents(await queryLocalRequestLogs(collection.path, query))
  expect(requestLogLatest(groups[0]!).id).toBe("latest-a")
  expect(groups[0]!.at(-1)!.id).toBe("final-earlier")
})

test("recent requests remain responsive with thousands of historical groups and preserve pagination", async () => {
  const collection = getSqliteDatabase().collection("history/scaled-request-chains/usageEvents")
  const seed = event("scale-seed")
  await collection.doc(seed.id).set(seed)
  const events = [seed, ...Array.from({ length: 4_000 }, (_, index) => event(`scale-${String(index).padStart(5, "0")}`, {
    gatewayKeyId: `key-${index % 4}`,
    completedAt: new Date(Date.parse(query.from) + index * 20_000).toISOString(),
    ...(index >= 3_900 ? { requestId: `chain-${Math.floor(index / 2)}`, gatewayKeyId: "chain-key", attemptIndex: index % 2, requestFinal: index % 2 === 1, status: index % 2 ? 200 : 500 } : {}),
  }))]
  const insert = getDatabase().query("INSERT INTO rawroute_documents(path, collection_path, document_id, data) VALUES (?, ?, ?, ?)")
  getDatabase().transaction(() => {
    for (const row of events.slice(1)) insert.run(`${collection.path}/${row.id}`, collection.path, row.id, JSON.stringify(row))
  })()
  const started = performance.now()
  const rows = await queryLocalRequestLogs(collection.path, query)
  // This guards the synchronous SQLite/event-loop regression, with headroom for slow CI.
  expect(performance.now() - started).toBeLessThan(2_000)
  expect(rows).toEqual(selectRequestLogGroups(events, query))
  const first = groupRequestLogEvents(rows)
  expect(first).toHaveLength(26)
  const last = requestLogLatest(first[24]!)
  const nextQuery = { ...query, after: { at: last.completedAt, id: last.id } }
  const next = await queryLocalRequestLogs(collection.path, nextQuery)
  expect(next).toEqual(selectRequestLogGroups(events, nextQuery))
  expect(new Set([...first.slice(0, 25).flat(), ...next].map(row => row.id)).size).toBe(first.slice(0, 25).flat().length + next.length)
}, 10_000)

test("request log API limits requests rather than attempts and exposes payload-model filtering", async () => {
  await runInWorkspace({ id: "grouped-api", storageMode: "scoped" }, async () => {
    for (let index = 0; index < 27; index++) {
      const requestId = `chain-${String(index).padStart(2, "0")}`
      await recordUsageEvent(event(`${requestId}-main`, { requestId, requestedModel: "payload-combo", attemptIndex: 0, requestFinal: false, status: 400 }), null)
      await recordUsageEvent(event(`${requestId}-fallback`, { requestId, requestedModel: "payload-combo", attemptIndex: 1, requestFinal: true }), null)
    }
    const params = new URLSearchParams({ ...query, model: "payload-combo", status: "recovered" })
    const first = await (await GET(new Request(`http://localhost/api/admin/request-logs?${params}`))).json() as RequestLogsPage
    expect(first.events).toHaveLength(50)
    expect(groupRequestLogEvents(first.events)).toHaveLength(25)
    expect(first.models).toContainEqual({ id: "payload-combo", name: "payload-combo", provider: null })
    expect(first.nextCursor).toBeString()
    params.set("cursor", first.nextCursor!)
    const second = await (await GET(new Request(`http://localhost/api/admin/request-logs?${params}`))).json() as RequestLogsPage
    expect(second.events).toHaveLength(4)
    expect(second.nextCursor).toBeNull()
    expect(new Set([...first.events, ...second.events].map(row => row.id)).size).toBe(54)
  })
})

test("request history and filters use resolved group names for gateway, upstream and alias IDs", async () => {
  await runInWorkspace({ id: "resolved-history-names", storageMode: "scoped" }, async () => {
    const provider = await upsertProvider({ name: "Provider", prefix: "resolved", baseUrl: "https://example.test/v1", protocol: "openai-chat", authType: "none", headers: {}, enabled: true })
    const model = await upsertModel(provider.id, { name: "GPT 6.1 Sol", gatewayModelId: "resolved/gpt-6.1-sol", upstreamModel: "gpt-6.1-sol", enabled: true })
    const group = (await syncModelPricingGroups()).find(entry => entry.memberModelIds.includes(model.id))!
    await updatePricingGroup(group.id, group.memberModelIds, undefined, "GPT-6.1 Sol")
    await upsertAlias({ alias: "sol-alias", name: "Alias label", targetModelId: model.gatewayModelId })
    const ids = [model.gatewayModelId, model.upstreamModel, "sol-alias"]
    await upsertCombo({ combo: "sol-route", name: "Sol Route", members: [{ modelId: model.gatewayModelId }] })
    const empty = await (await GET(new Request(`http://localhost/api/admin/request-logs?${new URLSearchParams(query)}`))).json() as RequestLogsPage
    expect(empty.events).toHaveLength(0)
    expect(empty.models.filter(option => option.provider === "Provider")).toEqual([{ id: model.gatewayModelId, name: model.name, provider: "Provider" }])
    expect(empty.models).toContainEqual({ id: "sol-alias", name: "Alias label", provider: null, route: true })
    expect(empty.models).toContainEqual({ id: "sol-route", name: "Sol Route", provider: null, route: true })
    for (const [index, gatewayModelId] of ids.entries()) await recordUsageEvent(event(`resolved-${index}`, { gatewayModelId, providerId: provider.id }), null)
    const response = await GET(new Request(`http://localhost/api/admin/request-logs?${new URLSearchParams(query)}`))
    expect(response.status).toBe(200)
    const page = await response.json() as RequestLogsPage
    expect(page.events).toHaveLength(3)
    expect(page.events.every(row => row.modelName === "GPT-6.1 Sol")).toBe(true)
    expect(page.models).toEqual(empty.models)
    const filtered = await (await GET(new Request(`http://localhost/api/admin/request-logs?${new URLSearchParams({ ...query, model: model.gatewayModelId })}`))).json() as RequestLogsPage
    expect(filtered.events.map(row => row.gatewayModelId).sort()).toEqual(ids.slice(0, 2).sort())
  })
})

test("endpoint exposes historical model options from returned rows and filters by their ID", async () => {
  await runInWorkspace({ id: "historical-model-options", storageMode: "scoped" }, async () => {
    const configuredKey = await createApiKey("Configured key without traffic")
    await recordUsageEvent(event("historical-one", { gatewayModelId: "removed/model" }), null)
    await recordUsageEvent(event("historical-two", { gatewayModelId: "removed/model" }), null)
    await recordUsageEvent(event("another-model", { gatewayModelId: "shared/model", gatewayKeyId: "deleted-key" }), null)
    const params = new URLSearchParams(query)
    const page = await (await GET(new Request(`http://localhost/api/admin/request-logs?${params}`))).json() as RequestLogsPage
    expect(page.models.filter(model => model.id === "removed/model")).toEqual([{ id: "removed/model", name: "removed/model", provider: null }])
    expect(page.events.find(row => row.gatewayModelId === "removed/model")?.modelName).toBeNull()
    expect(page.keys).toContainEqual({ id: "deleted-key", name: "Unknown key · deleted-" })
    expect(page.keys).toContainEqual({ id: configuredKey.id, name: configuredKey.name })
    expect(JSON.stringify(page.keys)).not.toContain(configuredKey.key)
    const retired = await createApiKey("Retired logs key")
    await recordUsageEvent(event("retired-log", { gatewayKeyId: retired.id }), null)
    await deleteApiKey(retired.id)
    const afterDelete = await (await GET(new Request(`http://localhost/api/admin/request-logs?${new URLSearchParams(query)}`))).json() as RequestLogsPage
    expect(afterDelete.keys).toContainEqual({ id: retired.id, name: "Retired logs key" })
    expect(afterDelete.events.find(row => row.id === "retired-log")?.keyName).toBe("Retired logs key")
    const ghostFilter = await (await GET(new Request(`http://localhost/api/admin/request-logs?${new URLSearchParams({ ...query, key: "ghost-filter-key" })}`))).json() as RequestLogsPage
    expect(ghostFilter.keys).toContainEqual({ id: "ghost-filter-key", name: "Unknown key · ghost-fi" })
    await runInWorkspace({ id: "foreign-logs-view", storageMode: "scoped" }, async () => {
      const foreign = await (await GET(new Request(`http://localhost/api/admin/request-logs?${new URLSearchParams(query)}`))).json() as RequestLogsPage
      expect(foreign.keys.some(option => option.id === retired.id)).toBe(false)
    })
    const keyed = await (await GET(new Request(`http://localhost/api/admin/request-logs?${new URLSearchParams({ ...query, key: "deleted-key" })}`))).json() as RequestLogsPage
    expect(keyed.events.map(row => row.id)).toEqual(["another-model"])
    params.set("model", "removed/model")
    const filtered = await (await GET(new Request(`http://localhost/api/admin/request-logs?${params}`))).json() as RequestLogsPage
    expect(filtered.events.map(row => row.id)).toEqual(["historical-one", "historical-two"])
    expect(filtered.models).toContainEqual({ id: "removed/model", name: "removed/model", provider: null })
  })
})

test("request log responses retain reasoning and tool metadata, including explicit zero", async () => {
  await runInWorkspace({ id: "request-log-metadata", storageMode: "scoped" }, async () => {
    await recordUsageEvent(event("with-metadata", { reasoningEffort: "xhigh", toolCount: 2 }), null)
    await recordUsageEvent(event("no-tools", { toolCount: 0 }), null)
    await recordUsageEvent(event("metadata-unavailable"), null)

    const page = await (await GET(new Request(`http://localhost/api/admin/request-logs?${new URLSearchParams(query)}`))).json() as RequestLogsPage
    expect(page.events.find(row => row.id === "with-metadata")).toMatchObject({ reasoningEffort: "xhigh", toolCount: 2 })
    expect(page.events.find(row => row.id === "no-tools")).toMatchObject({ toolCount: 0 })
    expect(page.events.find(row => row.id === "metadata-unavailable")).not.toHaveProperty("toolCount")
  })
})

test("SQLite request history reads new metadata and older rows without conversion", async () => {
  const collection = getSqliteDatabase().collection("history/metadata/usageEvents")
  await collection.doc("new-metadata").set(event("new-metadata", { reasoningEffort: "medium", toolCount: 0 }))
  await collection.doc("old-event").set(event("old-event"))

  const rows = await queryLocalRequestLogs(collection.path, query)
  expect(rows.find(row => row.id === "new-metadata")).toMatchObject({ reasoningEffort: "medium", toolCount: 0 })
  expect(rows.find(row => row.id === "old-event")).not.toHaveProperty("reasoningEffort")
  expect(rows.find(row => row.id === "old-event")).not.toHaveProperty("toolCount")
})

test("SQL keyset pages equal timestamps without gaps and filters before the hard bound", async () => {
  const collection = getSqliteDatabase().collection("history/one/usageEvents")
  for (let i = 0; i < 130; i++) await collection.doc(`id-${String(i).padStart(3, "0")}`).set(event(`id-${i}`, { status: i >= 70 ? 500 : 200, gatewayModelId: i >= 70 ? "late-model" : "model", gatewayKeyId: i >= 100 ? "late-key" : "key" }))
  const ids: string[] = []
  let pageQuery: RequestLogQuery = query
  for (let page = 0; page < 6; page++) {
    const rows = await queryLocalRequestLogs(collection.path, pageQuery)
    expect(rows).toHaveLength(page < 5 ? 26 : 5)
    ids.push(...rows.slice(0, 25).map(row => row.id))
    if (rows.length <= 25) break
    const last = rows[24]!
    pageQuery = { ...query, after: { at: last.completedAt, id: last.id } }
  }
  expect(ids).toEqual(Array.from({ length: 130 }, (_, i) => `id-${String(i).padStart(3, "0")}`))
  expect(new Set(ids).size).toBe(130)
  const failures = await queryLocalRequestLogs(collection.path, { ...query, status: "failed" })
  expect(failures).toHaveLength(26)
  expect(failures.every(row => row.status === 500)).toBe(true)
  expect((await queryLocalRequestLogs(collection.path, { ...query, model: "late-model" })).every(row => row.gatewayModelId === "late-model")).toBe(true)
  expect(await queryLocalRequestLogs(collection.path, { ...query, model: "late-model" })).toHaveLength(26)
  expect(await queryLocalRequestLogs(collection.path, { ...query, model: "missing" })).toEqual([])
  const keyQuery: RequestLogQuery = { ...query, key: "late-key", model: "late-model", status: "failed" }
  const keyPage = await queryLocalRequestLogs(collection.path, keyQuery)
  expect(keyPage).toHaveLength(26)
  expect(keyPage.every(row => row.gatewayKeyId === "late-key" && row.gatewayModelId === "late-model" && row.status === 500)).toBe(true)
  const last = keyPage[24]!
  const keyNext = await queryLocalRequestLogs(collection.path, { ...keyQuery, after: { at: last.completedAt, id: last.id } })
  expect(keyNext).toHaveLength(5)
  expect(new Set([...keyPage.slice(0, 25), ...keyNext].map(row => row.id)).size).toBe(30)
  expect(await queryLocalRequestLogs(collection.path, { ...query, key: "missing" })).toEqual([])
  expect(await queryLocalRequestLogs("history/two/usageEvents", query)).toEqual([])
})

test("SQL cursor crosses timestamp boundaries and excludes the frozen upper bound", async () => {
  const collection = getSqliteDatabase().collection("history/range/usageEvents")
  for (const row of [event("a"), event("b"), event("older", { completedAt: query.from }), event("too-new", { completedAt: query.to })]) await collection.doc(row.id).set(row)
  const rows = await queryLocalRequestLogs(collection.path, { ...query, after: { at: event("b").completedAt, id: "a" } })
  expect(rows.map(row => row.id)).toEqual(["b", "older"])
})

test("invalid ranges, parameters and cursors are rejected and cursors bind workspace and filters", () => {
  const params = () => new URLSearchParams({ ...query })
  const cursor = requestLogCursor(query, "one", event("last"))
  const valid = params(); valid.set("cursor", cursor)
  expect(parseRequestLogQuery(valid, "one").after?.id).toBe("last")
  expect(() => parseRequestLogQuery(valid, "two")).toThrow()
  valid.set("model", "other")
  expect(() => parseRequestLogQuery(valid, "one")).toThrow()
  valid.set("model", "")
  valid.set("key", "different-key")
  expect(() => parseRequestLogQuery(valid, "one")).toThrow()
  for (const [key, value] of [["cursor", "!"], ["cursor", ""], ["cursor", "a".repeat(4097)], ["from", "garbage"], ["from", query.to], ["status", "unknown"], ["status", ""], ["key", "a".repeat(513)], ["limit", "100000"]]) {
    const invalid = params(); invalid.set(key!, value!)
    expect(() => parseRequestLogQuery(invalid, "one")).toThrow()
  }
  const duplicateKey = params(); duplicateKey.append("key", "another")
  expect(() => parseRequestLogQuery(duplicateKey, "one")).toThrow()
})

test("memory history is scoped and returns a cursor with the same frozen range", async () => {
  await runInWorkspace({ id: "history-memory", storageMode: "scoped" }, async () => {
    for (let i = 0; i < 55; i++) await recordUsageEvent(event(`memory-${String(i).padStart(3, "0")}`), null)
    const first = await listRequestLogs(query)
    expect(first.events).toHaveLength(25)
    expect(first.nextCursor).not.toBeNull()
    const params = new URLSearchParams({ ...query, cursor: first.nextCursor! })
    const second = await listRequestLogs(parseRequestLogQuery(params, "history-memory"))
    expect(second.events).toHaveLength(25)
    expect(second.nextCursor).not.toBeNull()
    params.set("cursor", second.nextCursor!)
    const third = await listRequestLogs(parseRequestLogQuery(params, "history-memory"))
    expect(third.events).toHaveLength(5)
    expect(third.nextCursor).toBeNull()
    expect([...first.events, ...second.events, ...third.events].map(row => row.id)).toEqual(Array.from({ length: 55 }, (_, i) => `memory-${String(i).padStart(3, "0")}`))
    expect(third.to).toBe(query.to)
    expect(second.to).toBe(query.to)
    await recordUsageEvent(event("selected-1", { gatewayKeyId: "selected-key" }), null)
    await recordUsageEvent(event("selected-2", { gatewayKeyId: "selected-key" }), null)
    expect((await listRequestLogs({ ...query, key: "selected-key" })).events.map(row => row.id)).toEqual(["selected-1", "selected-2"])
    expect((await listRequestLogs({ ...query, key: "selected-key", status: "failed" })).events).toEqual([])
  })
  await runInWorkspace({ id: "history-empty", storageMode: "scoped" }, async () => { expect((await listRequestLogs(query)).events).toEqual([]) })
})

test("owner executions stay separate with their own outcomes, pagination and resolved-model filters", async () => {
  const collection = getSqliteDatabase().collection("history/shared-owner/usageEvents")
  const sharedUsage = { shareId: "share", role: "owner" as const, peerWorkspaceId: "consumer", peerWorkspaceName: "HT Non SHI", sourceGatewayModelId: "codex/luna" }
  const events = Array.from({ length: 30 }, (_, index) => event(`owner-${String(index).padStart(2, "0")}`, {
    requestId: "consumer-chain", gatewayKeyId: "shared-workspace:consumer",
    attemptIndex: index, requestFinal: index === 29, status: index % 2 ? 200 : 503, sharedUsage,
    requestedModel: "luna-alias", gatewayModelId: "codex/luna",
    routing: { modelId: "codex/luna", modelName: "Luna", routeName: "Clever" },
  }))
  for (const row of events) await collection.doc(row.id).set(row)
  for (const status of ["all", "failed", "success", "recovered", "incomplete"] as const) {
    const selected = { ...query, status, model: "codex/luna" }
    expect(await queryLocalRequestLogs(collection.path, selected)).toEqual(selectRequestLogGroups(events, selected))
  }
  expect(await queryLocalRequestLogs(collection.path, { ...query, status: "recovered" })).toEqual([])
  expect(await queryLocalRequestLogs(collection.path, { ...query, status: "incomplete" })).toEqual([])
  const first = await queryLocalRequestLogs(collection.path, query)
  expect(first).toHaveLength(26)
  expect(groupRequestLogEvents(first)).toHaveLength(26)
  const last = first[24]!
  const next = await queryLocalRequestLogs(collection.path, { ...query, after: { at: last.completedAt, id: last.id } })
  expect(next).toHaveLength(5)
  expect(new Set([...first.slice(0, 25), ...next].map(row => row.id)).size).toBe(30)
  expect(first[0]).toMatchObject({ requestId: "consumer-chain", attemptIndex: 0, requestFinal: false, sharedUsage })
  const target = event("snapshot-target", { gatewayModelId: "old-alias", routing: { modelId: "provider/actual", modelName: "Actual" } })
  await collection.doc(target.id).set(target)
  expect(await queryLocalRequestLogs(collection.path, { ...query, model: "provider/actual" })).toEqual([target])
})

test("shared source is named in request-log keys and snapshots survive current catalog labels", async () => {
  await runInWorkspace({ id: "shared-log-labels", storageMode: "scoped" }, async () => {
    await recordUsageEvent(event("owner", {
      gatewayKeyId: "shared-workspace:consumer", requestId: "ingress", attemptIndex: 1, requestFinal: true,
      routing: { modelId: "codex/luna", modelName: "Original Luna", routeName: "Clever" },
      sharedUsage: { shareId: "share", role: "owner", peerWorkspaceId: "consumer", peerWorkspaceName: "HT Non SHI", sourceGatewayModelId: "codex/luna" },
    }), null)
    const page = await (await GET(new Request(`http://localhost/api/admin/request-logs?${new URLSearchParams(query)}`))).json() as RequestLogsPage
    expect(page.events[0]).toMatchObject({ modelName: "Original Luna", routing: { routeName: "Clever" }, requestId: "ingress" })
    expect(page.keys).toContainEqual({ id: "shared-workspace:consumer", name: "Shared usage · HT Non SHI" })
    expect(page.models).toContainEqual({ id: "codex/luna", name: "Original Luna", provider: null })
  })
})
