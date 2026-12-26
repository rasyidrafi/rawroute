import { describe, expect, test } from "bun:test"
import type { CanonicalModelSummary, Model, Provider } from "../contracts/domain"
import { planCatalog } from "./catalog-plan"

const provider = { id: "p", prefix: "local" } as Provider
const entry = (id: string): CanonicalModelSummary => ({ id: `remote/${id}`, provider: "remote", name: `Catalog ${id}`, family: null, pricing: { inputMicrosPerMillion: 0, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], contextLimit: null, source: "models.dev" })
const model = (overrides: Partial<Model> = {}): Model => ({ id: "existing", providerId: "p", gatewayModelId: "local/old", name: "Edited", upstreamModel: "a", enabled: false, source: "custom", createdAt: "old", ...overrides })
const link = { action: "link", providerId: "remote", autoEnable: false } as const

describe("catalog planner", () => {
  test("linked matches take precedence even when ambiguous; switching reindexes detached models", () => {
    const linked = model({ source: "linked", linked: { catalogId: "remote/a", listed: true, originalName: "A" } })
    const custom = model({ id: "custom" })
    const entries = [entry("a"), entry("a")]
    const result = planCatalog(provider, [custom, linked], new Set(), link, entries)
    expect(result.changes.map(change => change.model.id)).toEqual([linked.id])
    const ambiguous = planCatalog(provider, [custom, linked, { ...linked, id: "second" }], new Set(), link, entries)
    expect(ambiguous.counts).toEqual({ added: 0, matched: 0, conflicts: 1, custom: 1 })
    expect(ambiguous.changes).toEqual([])
    const previous = { ...provider, catalogLink: { providerId: "previous", autoEnable: false, lastSyncedAt: "" } }
    const old = model({ source: "linked", linked: { catalogId: "previous/a", listed: true, originalName: "A" } })
    const switched = planCatalog(previous, [old], new Set(), link, [entry("a"), { ...entry("a"), id: "a" }])
    expect(switched.counts).toEqual({ added: 0, matched: 1, conflicts: 1, custom: 0 })
    expect(switched.changes[0].model.id).toBe(old.id)
  })
  test("matches exactly and preserves user settings on link and sync", () => {
    const original = model({ requestDefaults: { serviceTier: "fast" } })
    const result = planCatalog(provider, [original], new Set([original.gatewayModelId]), link, [entry("a")])
    expect(result.counts).toEqual({ added: 0, matched: 1, custom: 0, conflicts: 0 })
    expect(result.changes[0].model).toMatchObject({ id: "existing", name: "Edited", enabled: false, requestDefaults: original.requestDefaults, linked: { catalogId: "remote/a", listed: true } })
    const synced = planCatalog({ ...provider, catalogLink: result.link }, [result.changes[0].model], new Set([original.gatewayModelId]), { ...link, action: "sync", autoEnable: true }, [entry("a")])
    expect(synced.changes[0].model.enabled).toBe(false)
    expect(original.source).toBe("custom")
  })
  test("adds only unreserved IDs and initializes partial pricing", () => {
    const priced = { ...entry("a"), pricingInput: { pricing: { inputMicrosPerMillion: 12 }, contextTiers: [], serviceTiers: [] } }
    const result = planCatalog(provider, [], new Set(["local/b"]), link, [priced, entry("b"), entry("a")])
    expect(result.counts).toEqual({ added: 1, matched: 0, custom: 0, conflicts: 1 })
    expect(result.changes[0].model).toMatchObject({ id: "", gatewayModelId: "local/a", enabled: false })
    expect(result.changes[0].pricing?.rates).toMatchObject({ inputMicrosPerMillion: 12, outputMicrosPerMillion: 0 })
    expect(result.link?.autoDelete).toBe(false)
  })
  test("retains missing linked models and safely detaches on unlink or switching", () => {
    const linked = model({ source: "linked", linked: { catalogId: "remote/a", listed: true, originalName: "A" } })
    const current = { ...provider, catalogLink: { providerId: "remote", autoEnable: false, lastSyncedAt: "old" } }
    expect(planCatalog(current, [linked], new Set(), { ...link, action: "sync" }, []).changes[0].model.linked?.listed).toBe(false)
    expect(planCatalog(current, [linked], new Set(), { action: "unlink" }, []).changes[0].model).toMatchObject({ id: "existing", source: "custom", enabled: false })
    const switched = planCatalog(current, [linked], new Set(), { ...link, providerId: "other" }, [])
    expect(switched.changes[0].model.source).toBe("custom")
    expect(switched.changes[0].model.linked).toBeUndefined()
  })
  test("settings updates link flags without touching models", () => {
    const linked = model({ source: "linked", linked: { catalogId: "remote/a", listed: true, originalName: "A" } })
    const current = { ...provider, catalogLink: { providerId: "remote", autoEnable: false, autoDelete: false, lastSyncedAt: "old" } }
    const result = planCatalog(current, [linked], new Set(), { action: "settings", autoEnable: true, autoDelete: true }, [])
    expect(result.link).toEqual({ providerId: "remote", autoEnable: true, autoDelete: true, lastSyncedAt: "old" })
    expect(result.changes).toEqual([])
    expect(() => planCatalog(provider, [], new Set(), { action: "settings", autoEnable: true, autoDelete: true }, [])).toThrow("no linked catalog")
  })
  test("prune targets only linked models missing from the catalog", () => {
    const linked = model({ id: "listed", source: "linked", linked: { catalogId: "remote/a", listed: true, originalName: "A" } })
    const removed = model({ id: "removed", source: "linked", linked: { catalogId: "remote/gone", listed: true, originalName: "Gone" } })
    const unlisted = model({ id: "unlisted", source: "linked", linked: { catalogId: "remote/gone-too", listed: false, originalName: "Gone too" } })
    const custom = model({ id: "custom", gatewayModelId: "local/a-custom", upstreamModel: "a" })
    const current = { ...provider, catalogLink: { providerId: "remote", autoEnable: false, autoDelete: false, lastSyncedAt: "old" } }
    const result = planCatalog(current, [linked, removed, unlisted, custom], new Set(), { action: "prune" }, [entry("a")])
    expect(result.link).toBe(current.catalogLink)
    expect(result.changes.map(({ model }) => model.id)).toEqual(["removed", "unlisted"])
    expect(result.changes[0].model.linked?.listed).toBe(false)
    expect(() => planCatalog(current, [], new Set(), { action: "prune" }, [])).toThrow("not found")
  })
  test("deletion requires a nonempty snapshot of the current catalog", () => {
    const current = { ...provider, catalogLink: { ...link, autoDelete: true, lastSyncedAt: "old" } }
    for (const action of [{ action: "prune" }, { ...link, action: "sync", autoDelete: true }] as const) {
      expect(() => planCatalog(current, [], new Set(), action, [])).toThrow("not found")
      expect(() => planCatalog(current, [], new Set(), action, [{ ...entry("a"), provider: "previous" }])).toThrow("link changed")
    }
  })
  test("sync never marks conflicting listed models for deletion", () => {
    const current = { ...provider, catalogLink: { ...link, autoDelete: true, lastSyncedAt: "old" } }
    const models = ["one", "two"].map(id => model({ id, source: "linked", linked: { catalogId: "remote/a", listed: true, originalName: "A" } }))
    const result = planCatalog(current, models, new Set(), { ...link, action: "sync", autoDelete: true }, [entry("a")])
    expect(result.counts.conflicts).toBe(1)
    expect(result.changes).toEqual([])
  })
  test("ambiguous matches conflict and reset restores catalog fields", () => {
    const result = planCatalog(provider, [model(), model({ id: "two" })], new Set(), link, [entry("a")])
    expect(result.counts.conflicts).toBe(1)
    expect(result.changes).toHaveLength(0)
    const linked = model({ source: "linked", protocolOverride: "anthropic-messages", linked: { catalogId: "remote/a", listed: false, originalName: "A" } })
    const reset = planCatalog(provider, [linked], new Set(), { action: "reset", modelId: "existing" }, [entry("a")]).changes[0].model
    expect(reset).toMatchObject({ id: "existing", gatewayModelId: "local/old", name: "Catalog a", enabled: false, linked: { listed: true } })
    expect(reset.protocolOverride).toBeUndefined()
  })
  test("preview identifies matched, new, retained and skipped models", () => {
    const result = planCatalog(provider, [model(), model({ id: "other", gatewayModelId: "local/private", upstreamModel: "private" })],
      new Set(["local/c"]), { ...link, action: "preview" }, [entry("a"), entry("b"), entry("c")])
    expect(result.review?.matched).toEqual([{ name: "Edited", upstreamId: "a", gatewayId: "local/old" }])
    expect(result.review?.added[0].gatewayId).toBe("local/b")
    expect(result.review?.custom[0].upstreamId).toBe("private")
    expect(result.review?.conflicts[0].reason).toContain("local/c")
  })
  test("preview has no changes", () => {
    const result = planCatalog(provider, [], new Set(), { ...link, action: "preview" }, [entry("a")])
    expect(result.counts.added).toBe(1)
    expect(result.changes).toEqual([])
    expect(result.link).toBeUndefined()
  })
})
