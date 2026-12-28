import { expect, test } from "bun:test"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { catalogModels } from "../../contracts/catalog"
import type { Model, Provider, ProviderApiKey, SharedModelView } from "../../contracts/domain"
import { observeRealtime, realtimeCatalog } from "../codex/realtime-access"
import { imageCatalog } from "./images"
import { gatewayModelListing } from "./model-listing"

test("public listing preserves catalog order, target identity and current share and Codex access", () => {
  runInWorkspace({ id: "listing", storageMode: "scoped" }, () => {
    const createdAt = "2025-01-01T00:00:00Z"
    const provider: Provider = { id: "p", name: "P", prefix: "p", enabled: true, protocol: "openai-chat", createdAt,
      authType: "bearer", baseUrl: "", headers: {}, apiKeyCount: 1, enabledApiKeyCount: 1, modelCount: 0, enabledModelCount: 0 }
    const codex = { ...provider, id: "c", prefix: "codex" }
    const providers = [provider, codex]
    const account: ProviderApiKey = { id: "key", providerId: "c", key: "", name: "", accountId: "a", credentialKind: "codex-oauth", enabled: true, createdAt }
    const accounts = [account]
    const model: Model = { id: "doc", gatewayModelId: "public", providerId: "p", name: "", enabled: true, upstreamModel: "up", createdAt }
    const models: Model[] = [model, { ...model, id: "public", gatewayModelId: "shadow", enabled: false },
      { ...model, id: "gone", gatewayModelId: "", source: "discovered", discovery: { stale: true, accountIds: [] } },
      { ...model, id: "live", gatewayModelId: "codex/gpt-realtime", providerId: "c", enabled: false },
      { ...model, id: "image", gatewayModelId: "codex/gpt-image-2", providerId: "c" }]
    const aliases = ["public", "doc", "gone", "shared"].map(id => ({ id, alias: `alias-${id}`, name: "", targetModelId: id,
      sharedModelId: id === "shared" ? "grant" : undefined, createdAt }))
    const combos = ["alias-doc", "public", "shared"].map(id => ({ id, combo: `combo-${id}`, name: "", createdAt,
      members: [{ modelId: id, sharedModelId: id === "shared" ? "grant" : undefined }] }))
    const shares = [{ id: "grant", status: "active" } as SharedModelView]
    function check() {
      const rows = realtimeCatalog(codex, models, accounts)
      const images = imageCatalog(providers, models, accounts)
      const expected = catalogModels(providers, models, aliases, combos, shares).filter(entry => !images.some(image => image.id === entry.id) &&
        (!["openai-realtime", "openai-audio"].includes(entry.protocol) || rows.some(row => row.id === entry.id && row.status !== "unavailable")))
      expect(gatewayModelListing(providers, models, aliases, combos, shares, accounts)).toEqual([...expected, ...images])
    }
    check()
    provider.protocol = "openai-responses"
    model.protocolOverride = "openai-chat"
    check()
    expect(gatewayModelListing(providers, models, aliases, combos, shares, accounts).find(row => row.id === "public")?.protocol).toBe("openai-chat")
    expect(gatewayModelListing(providers, models, aliases, combos, shares, accounts).find(row => row.id === "alias-doc")?.protocol).toBe("openai-chat")
    shares[0].status = "paused"
    observeRealtime(account, "gpt-realtime-mini", false)
    model.enabled = false
    check()
    account.enabled = false
    check()
  })
})
