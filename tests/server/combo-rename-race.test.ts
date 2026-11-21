import "../../apps/console/src/server/composition"
import { afterEach, expect, test } from "bun:test"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { POST as saveCombo } from "../../packages/gateway-ai/src/server/routes/api/admin/combos/index"
import { POST as saveEditor } from "../../packages/gateway-ai/src/server/routes/api/admin/model-editor/index"
import { _resetMemoryBackend, listCombos, upsertCombo, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"

const previousPath = process.env.SQLITE_PATH
const originalFetch = globalThis.fetch
afterEach(async () => {
  globalThis.fetch = originalFetch
  await closeLocalDatabase()
  process.env.STORAGE_BACKEND = "memory"
  if (previousPath === undefined) delete process.env.SQLITE_PATH
  else process.env.SQLITE_PATH = previousPath
})

for (const backend of ["memory", "sqlite"] as const) test(`${backend}: combo save rejects a model renamed during its policy probe`, async () => {
  process.env.STORAGE_BACKEND = backend
  if (backend === "sqlite") process.env.SQLITE_PATH = ":memory:"
  _resetMemoryBackend()
  await runInWorkspace({ id: "combo-rename-race" }, async () => {
    const provider = await upsertProvider({ name: "Provider", prefix: "race", baseUrl: "https://example.test", protocol: "openai-chat", authType: "none", enabled: true })
    const model = await upsertModel(provider.id, { name: "Model", gatewayModelId: "race/old", upstreamModel: "model" })
    let probeStarted!: () => void
    let releaseProbe!: () => void
    const started = new Promise<void>(resolve => { probeStarted = resolve })
    const release = new Promise<void>(resolve => { releaseProbe = resolve })
    globalThis.fetch = Object.assign(async () => { probeStarted(); await release; return new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }) }, { preconnect: originalFetch.preconnect })
    const pending = saveCombo(new Request("http://localhost/api/admin/combos", { method: "POST", body: JSON.stringify({ combo: { combo: "race-combo", name: "Race", members: [{ modelId: "race/old", reasoning: { mode: "override", effort: "high" } }] } }) }))
    try {
      await Promise.race([started, pending.then(response => { throw new Error(`Expected a pending probe; got HTTP ${response.status}`) })])
      const renamed = await saveEditor(new Request("http://localhost/api/admin/model-editor", { method: "POST", body: JSON.stringify({ providerId: provider.id, modelId: model.id, identity: { gatewayModelId: "new" }, patch: {} }) }))
      expect(renamed.status).toBe(200)
    } finally { releaseProbe() }
    const response = await pending
    expect(response.status).toBe(400)
    expect(await response.text()).toContain("model changed")
    expect(await listCombos()).toEqual([])
    const ordinary = await saveCombo(new Request("http://localhost/api/admin/combos", { method: "POST", body: JSON.stringify({ combo: { combo: "race-combo", name: "Race", members: [{ modelId: "race/new" }] } }) }))
    expect(ordinary.status).toBe(200)
    // Direct store callers may retain unavailable or alias-like references.
    const legacy = await upsertCombo({ name: "Legacy", combo: "legacy", members: [{ modelId: "missing-model" }, { modelId: "alias-like" }] })
    expect(legacy.members.map(member => member.modelId)).toEqual(["missing-model", "alias-like"])
  })
})
