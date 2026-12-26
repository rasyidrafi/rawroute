import { expect, spyOn, test } from "bun:test"
import * as store from "../store"
import { resolveGatewayModel } from "./model-resolution"

test("alias routing follows independent snapshot replacements and reads credentials each time", async () => {
  const models = ["one", "two"].map(id => ({
    id, providerId: "p", gatewayModelId: `p/${id}`, name: id, upstreamModel: id, enabled: true, createdAt: "",
  }))
  const aliases = Array.from({ length: 64 }, (_, i) => ({
    id: String(i), alias: `alias-${i}`, name: `Alias ${i}`, targetModelId: "p/one", createdAt: "",
  }))
  const providers = spyOn(store, "listProviders").mockResolvedValue([{
    id: "p", prefix: "p", name: "P", protocol: "openai-chat", enabled: true, headers: {},
    baseUrl: "", authType: "none", createdAt: "", apiKeyCount: 0, enabledApiKeyCount: 0, modelCount: 2, enabledModelCount: 2,
  }])
  const targets = spyOn(store, "listModels").mockResolvedValue(models)
  const routes = spyOn(store, "listAliases").mockResolvedValue(aliases)
  const keys = spyOn(store, "listProviderApiKeys").mockResolvedValue([])
  try {
    expect((await resolveGatewayModel("alias-63")).upstreamModel).toBe("one")
    expect((await resolveGatewayModel("alias-63")).aliasName).toBe("Alias 63")
    routes.mockResolvedValue(aliases.map(alias => ({ ...alias, targetModelId: "p/two" })))
    expect((await resolveGatewayModel("alias-63")).upstreamModel).toBe("two")
    expect(keys).toHaveBeenCalledTimes(3)
    routes.mockResolvedValue(aliases.slice(0, -1))
    await expect(resolveGatewayModel("alias-63")).rejects.toMatchObject({ code: "model_not_found" })
  } finally {
    keys.mockRestore()
    routes.mockRestore()
    targets.mockRestore()
    providers.mockRestore()
  }
})
