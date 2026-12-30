import { expect, spyOn, test } from "bun:test"
import * as store from "../store"
import type { Model, Provider, ProviderApiKey } from "../../contracts/domain"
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

const providerTemplate: Provider = {
  id: "provider-codex", name: "Codex", prefix: "codex", baseUrl: "https://codex.example",
  protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true, createdAt: "",
  apiKeyCount: 2, enabledApiKeyCount: 2, modelCount: 1, enabledModelCount: 1,
}
const modelTemplate: Model = {
  id: "model-1", providerId: "provider-codex", gatewayModelId: "codex/gpt-test", name: "GPT Test",
  upstreamModel: "gpt-test", enabled: true, source: "discovered", createdAt: "",
}
const credentials: ProviderApiKey[] = ["a", "b"].map(id => ({
  id: `credential-${id}`, providerId: "provider-codex", name: id, key: `token-${id}`,
  credentialKind: "codex-oauth", accountId: `account-${id}`, enabled: true, createdAt: "",
}))

test("codex discovery credential eligibility", async () => {
  const providerSpy = spyOn(store, "listProviders").mockResolvedValue([providerTemplate])
  const modelSpy = spyOn(store, "listModels").mockResolvedValue([modelTemplate])
  const aliasSpy = spyOn(store, "listAliases").mockResolvedValue([])
  const keySpy = spyOn(store, "listProviderApiKeys").mockResolvedValue(credentials)
  const scenarios: Array<{ name: string; model?: Partial<Model>; provider?: Partial<Provider>; disabled?: string; expected?: string[]; error?: string }> = [
    { name: "discovered codex matches credential row id, not account id", model: { discovery: { accountIds: ["credential-b"], stale: false } }, expected: ["credential-b"] },
    { name: "missing listed credential id", model: { discovery: { accountIds: ["credential-gone"], stale: false } }, expected: [] },
    { name: "disabled listed credential remains scoped", model: { discovery: { accountIds: ["credential-a"], stale: false } }, disabled: "credential-a", expected: ["credential-a"] },
    { name: "stale retained observation", model: { discovery: { accountIds: ["credential-b"], stale: true } }, expected: ["credential-b"] },
    { name: "stale empty observation is unavailable", model: { discovery: { accountIds: [], stale: true } }, error: "model_not_found" },
    { name: "non-codex provider keeps all credentials", provider: { id: "provider-other", prefix: "ordinary" }, model: { providerId: "provider-other", gatewayModelId: "ordinary/gpt-test", discovery: { accountIds: ["credential-a"], stale: false } }, expected: ["credential-a", "credential-b"] },
    { name: "custom model keeps all credentials", model: { source: "custom", discovery: { accountIds: ["credential-a"], stale: false } }, expected: ["credential-a", "credential-b"] },
    { name: "missing discovery keeps all credentials", model: { discovery: undefined }, expected: ["credential-a", "credential-b"] },
  ]
  try {
    for (const scenario of scenarios) {
      const provider = { ...providerTemplate, ...scenario.provider }
      const model = { ...modelTemplate, ...scenario.model }
      providerSpy.mockResolvedValue([provider])
      modelSpy.mockResolvedValue([model])
      keySpy.mockResolvedValue(credentials.map(key => ({ ...key, providerId: provider.id, enabled: key.id !== scenario.disabled })))
      const resolution = resolveGatewayModel(model.gatewayModelId)
      if (scenario.error) {
        await expect(resolution).rejects.toMatchObject({ code: scenario.error })
        continue
      }
      const resolved = await resolution
      expect(resolved.upstream?.apiKeys.map(key => key.id)).toEqual(scenario.expected)
      expect(resolved.upstream?.codex).toBe(provider.prefix === "codex")
    }
  } finally {
    keySpy.mockRestore()
    aliasSpy.mockRestore()
    modelSpy.mockRestore()
    providerSpy.mockRestore()
  }
})
