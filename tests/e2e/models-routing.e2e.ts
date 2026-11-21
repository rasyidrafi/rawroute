import { expect, test } from "@playwright/test"

test("canonical routing page opens the shared model editor", async ({ page }) => {
  let login = await page.request.post("/api/auth/login", { data: { password: "123456" } })
  if (!login.ok()) login = await page.request.post("/api/auth/login", { data: { password: "private-password" } })
  expect(login.ok()).toBe(true)
  if ((await (await page.request.get("/api/admin/account")).json()).mustChangePassword) expect((await page.request.post("/api/admin/account/password", { data: { password: "private-password" } })).ok()).toBe(true)
  const headers = { "x-rawroute-workspace-id": "default" }
  const created = await page.request.post("/api/admin/providers", { headers, data: { provider: { name: "Routing editor", prefix: "routingeditor", baseUrl: "https://example.com/v1", protocol: "openai-chat", authType: "bearer" } } })
  expect(created.ok(), await created.text()).toBe(true)
  const { providerId } = await created.json()
  const added = await page.request.post("/api/admin/model-editor", { headers, data: { providerId, identity: { name: "Routing model", gatewayModelId: "model", upstreamModel: "model" }, patch: {} } })
  expect(added.ok(), await added.text()).toBe(true)
  await page.goto("/dashboard/ai/routing")
  await expect(page.getByRole("link", { name: "Models & routing" }).first()).toBeVisible()
  await expect(page.getByText("Combos", { exact: true })).toBeVisible()
  const search = page.getByRole("textbox", { name: "Search models and providers" })
  await search.fill("Routing editor")
  const edit = page.getByRole("button", { name: "Configure Routing model" })
  await expect(edit).toHaveText("")
  await expect(edit.locator("svg")).toBeVisible()
  await expect(page.getByRole("button", { name: "New group" }).locator("svg")).toBeVisible()
  await search.fill("no-such-model")
  await expect(page.getByText("No matching models.")).toBeVisible()
  await search.fill("")
  await page.getByRole("button", { name: "Configure Routing model" }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("tab", { name: "Pricing" })).toBeVisible()
  await dialog.getByRole("button", { name: "Cancel" }).click()
})

test("routing handles initial load and repricing history failure with retry", async ({ page }) => {
  let login = await page.request.post("/api/auth/login", { data: { password: "123456" } })
  if (!login.ok()) login = await page.request.post("/api/auth/login", { data: { password: "private-password" } })
  expect(login.ok()).toBe(true)
  if ((await (await page.request.get("/api/admin/account")).json()).mustChangePassword) expect((await page.request.post("/api/admin/account/password", { data: { password: "private-password" } })).ok()).toBe(true)
  let release!: () => void
  let reached!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const requested = new Promise<void>(resolve => { reached = resolve })
  await page.route("**/api/admin/model-editor", async route => { reached(); await gate; await route.continue() })
  let fail = true
  await page.route("**/api/admin/model-pricing/jobs", route => fail ? route.fulfill({ status: 500, json: { error: "Unavailable" } }) : route.fulfill({ json: { jobs: [] } }))
  await page.goto("/dashboard/ai/routing")
  await requested
  const loading = page.locator('[data-slot="dashboard-content-skeleton"]')
  await expect(loading).toBeVisible()
  await expect(loading.getByText("Models", { exact: true })).toBeVisible()
  await expect(loading.getByRole("button", { name: "New group" }).locator("svg")).toBeVisible()
  await expect(loading.getByText("Combos", { exact: true })).toBeVisible()
  release()
  await expect(loading).toHaveCount(0)
  await expect(page.getByRole("alert").filter({ hasText: "Unable to load repricing history" })).toBeVisible()
  fail = false
  await page.getByRole("button", { name: "Retry" }).click()
  await expect(page.getByText("No repricing history.")).toBeVisible()
})

test("shared recipient models are read-only and can be routed", async ({ page }) => {
  let login = await page.request.post("/api/auth/login", { data: { password: "123456" } })
  if (!login.ok()) login = await page.request.post("/api/auth/login", { data: { password: "private-password" } })
  expect(login.ok()).toBe(true)
  if ((await (await page.request.get("/api/admin/account")).json()).mustChangePassword) expect((await page.request.post("/api/admin/account/password", { data: { password: "private-password" } })).ok()).toBe(true)
  await page.route("**/api/admin/combos", route => route.fulfill({ json: { combos: [], models: [], sharedModels: [{ id: "shared", ownerWorkspaceId: "owner", ownerWorkspaceName: "Owner", sourceGatewayModelId: "owner/model", sourceModelName: "Shared model", qualifiedModelId: "owner/owner/model", status: "active" }] } }))
  await page.goto("/dashboard/ai/routing")
  const row = page.getByRole("row").filter({ hasText: "owner/model" })
  await expect(row.getByText("Available")).toBeVisible()
  await expect(row.getByRole("button", { name: /Configure|Edit/ })).toHaveCount(0)
  await row.getByRole("button", { name: "Create combo" }).click()
  await expect(page.getByRole("dialog").getByText("owner/owner/model")).toBeVisible()
})

test("routing model list error offers retry", async ({ page }) => {
  let login = await page.request.post("/api/auth/login", { data: { password: "123456" } })
  if (!login.ok()) login = await page.request.post("/api/auth/login", { data: { password: "private-password" } })
  expect(login.ok()).toBe(true)
  if ((await (await page.request.get("/api/admin/account")).json()).mustChangePassword) expect((await page.request.post("/api/admin/account/password", { data: { password: "private-password" } })).ok()).toBe(true)
  let fail = true
  await page.route("**/api/admin/model-editor", route => fail ? route.fulfill({ status: 500, json: { error: "Models failed" } }) : route.continue())
  await page.goto("/dashboard/ai/routing")
  await expect(page.getByText("Models unavailable")).toBeVisible()
  fail = false
  await page.getByRole("button", { name: "Try again" }).click()
  await expect(page.getByRole("button", { name: "New group" })).toBeVisible()
})
