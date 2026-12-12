import "../../apps/console/src/server/composition"
import { expect } from "bun:test"
import { testsInWorkspace } from "../helpers/workspace-test"
import { GET } from "../../packages/gateway-ai/src/server/routes/api/admin/request-logs/index"
import { _resetMemoryBackend, upsertModel, upsertProvider } from "../../packages/gateway-ai/src/server/store"
import { recordGatewayUsage, resetAnalyticsForTests } from "../../packages/gateway-ai/src/server/analytics"

const workspaceTest = testsInWorkspace("default")

workspaceTest("log picker keeps disabled models only for current filters or recorded requests", async () => {
  process.env.STORAGE_BACKEND = "memory"
  _resetMemoryBackend()
  resetAnalyticsForTests()
  for (const prefix of ["on", "off"]) {
    const provider = await upsertProvider({ name: prefix, prefix, baseUrl: "https://example.test/v1", protocol: "openai-responses", authType: "none", enabled: prefix === "on" })
    for (const name of ["active", "disabled"]) {
      await upsertModel(provider.id, { name, gatewayModelId: `${prefix}/${name}`, upstreamModel: name, enabled: name === "active" })
    }
  }
  async function ids(model = "") {
    const params = new URLSearchParams({ from: new Date(Date.now() - 60000).toISOString(), to: new Date(Date.now() + 60000).toISOString(), model })
    const response = await GET(new Request(`http://localhost/api/admin/request-logs?${params}`))
    expect(response.status).toBe(200)
    return (await response.json()).models.map((option: { id: string }) => option.id)
  }
  expect(await ids()).toEqual(["on/active"])
  expect(await ids("on/disabled")).toEqual(["on/active", "on/disabled"])
  await recordGatewayUsage({ gatewayKeyId: "key", gatewayModelId: "on/disabled", protocol: "openai-responses", startedAt: new Date().toISOString(), status: 200, durationMs: 1, metrics: { input: 2 } })
  expect(await ids()).toEqual(["on/active", "on/disabled"])
})
