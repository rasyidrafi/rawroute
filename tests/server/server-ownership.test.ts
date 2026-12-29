import { expect, test } from "bun:test"
import { serverRouteContributions, apiRoutes } from "../../apps/console/src/server/routes"
import { platformServerRoutes } from "../../packages/platform/src/server/routes"
import { aiServerRoutes } from "../../packages/gateway-ai/src/server/routes"
import { toolsServerRoutes } from "../../packages/gateway-tools/src/server/routes"
import { storageServerRoutes } from "../../packages/gateway-storage/src/server/routes"
import { observabilityServerRoutes } from "../../packages/platform/src/server/operational-logs/routes"
import { validateServerRoutes } from "../../packages/platform/src/contracts/http"

test("production uses all static owner contributions, with only composite health owned by console", () => {
  expect(serverRouteContributions.slice(0, 5)).toEqual([platformServerRoutes, aiServerRoutes, toolsServerRoutes, storageServerRoutes, observabilityServerRoutes])
  expect(serverRouteContributions.map(item => [item.id, item.routes.length])).toEqual([["platform", 10], ["ai", 65], ["tools", 3], ["storage", 3], ["observability", 3], ["console", 2]])
  expect(() => validateServerRoutes(serverRouteContributions)).not.toThrow()
  expect(Object.keys(apiRoutes).sort()).toEqual(serverRouteContributions.flatMap(item => item.routes.map(route => route.path)).sort())
  expect(serverRouteContributions[5]!.routes.map(route => route.path).sort()).toEqual(["/api/health", "/api/live"])
})

test("AI gateway routes preserve their owner and access scopes; Tools remains global", () => {
  const ai = new Map(aiServerRoutes.routes.map(route => [route.path, route.access]))
  expect(ai.get("/api/public/dashboard")).toBe("public")
  expect(ai.get("/api/public/usage/keys/:keyId")).toBe("public")
  expect(ai.get("/model/info")).toBe("public")
  expect(ai.get("/backend-api/codex/*")).toBe("gateway")
  expect(ai.get("/api/admin/providers/:providerId/catalog")).toBe("workspace")
  expect(ai.get("/api/admin/oauth-providers/reset-radar")).toBe("workspace")
  expect(ai.get("/api/admin/realtime")).toBe("workspace")
  expect(ai.get("/api/admin/realtime/:callId")).toBe("workspace")
  expect(ai.get("/api/admin/model-editor")).toBe("workspace")
  expect(ai.get("/api/admin/model-pricing/jobs")).toBe("workspace")
  for (const path of ["/api/linked-servers/status", "/api/linked-servers/invite", "/api/linked-servers/join", "/api/linked-servers/unlink"]) {
    expect(ai.get(path)).toBe("workspace")
    expect(aiServerRoutes.routes.find(route => route.path === path)?.options?.operationalLog).toBe("omit")
  }
  for (const path of ["/api/link/pair", "/api/link/manifest", "/api/link/push", "/api/link/pull", "/api/link/revoke"]) {
    expect(ai.get(path)).toBe("public")
    expect(aiServerRoutes.routes.find(route => route.path === path)?.options?.operationalLog).toBe("omit")
    expect(Object.keys(aiServerRoutes.routes.find(route => route.path === path)!.handlers)).toEqual(["POST"])
  }
  const pairLanding = aiServerRoutes.routes.find(route => route.path === "/pair")
  expect(pairLanding?.access).toBe("public")
  expect(pairLanding?.options?.operationalLog).toBe("omit")
  expect(Object.keys(pairLanding!.handlers)).toEqual(["GET"])
  expect(toolsServerRoutes.routes.map(route => [route.path, route.access])).toEqual([
    ["/api/admin/tool-gateway/status", "session"], ["/executor/api/*", "gateway"], ["/executor/api", "gateway"],
  ])
  expect(storageServerRoutes.routes.map(route => [route.path, route.access])).toContainEqual(["/api/admin/storage/recovery/:workspaceId", "session"])
  expect(observabilityServerRoutes.routes.every(route => route.options?.operationalLog === "omit")).toBe(true)
})
