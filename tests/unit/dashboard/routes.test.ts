import { expect, test } from "bun:test"
import { dashboardPageForPath, dashboardPages, isPagePath, pagePaths } from "../../../apps/console/src/frontend/contracts/dashboard/routes"
import { aiPagePaths, aiPages, publicKeyUsagePagePath } from "../../../packages/gateway-ai/src/contracts/pages"
import { aiApp } from "../../../packages/gateway-ai/src/web/navigation"
import { isNavigationItemActive } from "../../../packages/platform/src/web/shell-composition"

test("public key usage detail is one canonical browser route outside protected dashboard scopes", () => {
  expect(pagePaths.publicKeyUsage).toBe("/usage/keys/:keyId")
  expect(publicKeyUsagePagePath("opaque-id", "workspace_1")).toBe("/usage/keys/opaque-id?workspace=workspace_1")
  expect(isPagePath("/usage/keys/opaque-id")).toBe(true)
  expect(dashboardPageForPath("/usage/keys/opaque-id")).toBeUndefined()
})

test.each([
  ["callingRealtime", "realtime"],
  ["callingSkydive", "skydive"],
  ["callingDictation", "dictation"],
  ["callingSpeech", "speech"],
] as const)("%s is a workspace route under Voice & Calling", (page, service) => {
  const path = `/dashboard/ai/realtime/${service}` as const
  expect(aiPagePaths[page]).toBe(path)
  expect(pagePaths[page]).toBe(path)
  expect(dashboardPageForPath(path)).toBe(page)
  expect(isPagePath(path)).toBe(true)
  expect(dashboardPages[page]).toMatchObject({
    owner: "ai",
    app: "ai-gateway",
    scope: "workspace",
    skeleton: `calling-${service}`,
  })

  const activeItems = aiApp.navigation.flatMap(group => group.items)
    .filter(item => isNavigationItemActive(path, item, [aiApp]))
  expect(activeItems.map(item => item.href)).toEqual([aiPagePaths.realtime])
})

test("Codex Live is part of the realtime guide rather than a separate route", () => {
  expect(dashboardPageForPath("/dashboard/ai/realtime/live")).toBeUndefined()
  expect(isPagePath("/dashboard/ai/realtime/live")).toBe(false)
})

test("Linked Servers is a workspace settings route with canonical navigation", () => {
  expect(aiPagePaths.linkedServers).toBe("/dashboard/ai/linked-servers")
  expect(dashboardPageForPath(aiPagePaths.linkedServers)).toBe("linkedServers")
  expect(isPagePath(aiPagePaths.linkedServers)).toBe(true)
  expect(aiPages.linkedServers).toMatchObject({
    owner: "ai",
    app: "ai-gateway",
    scope: "workspace",
    skeleton: "linked-servers",
    title: "Linked Servers",
  })

  const items = aiApp.navigation.flatMap(group => group.items)
    .filter(item => isNavigationItemActive(aiPagePaths.linkedServers, item, [aiApp]))
  expect(items.map(item => item.href)).toEqual([aiPagePaths.linkedServers])
})
