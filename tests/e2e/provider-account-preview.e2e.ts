import { expect, test } from "./authenticated.fixture"

test("provider API key account page shows the selected key lookup", async ({ page }) => {
  const headers = { "x-rawroute-workspace-id": "default" }
  const created = await page.request.post("/api/admin/providers", { headers, data: { provider: { name: "Kenari", prefix: "kenari-detail", baseUrl: "https://kenari.id/v1", protocol: "openai-chat", authType: "bearer" } } })
  expect(created.ok()).toBe(true)
  const { providerId } = await created.json()
  const keyResponse = await page.request.post(`/api/admin/providers/${providerId}/api-keys`, { headers, data: { providerApiKey: { name: "Production key", key: "kn-e2e-test-secret" } } })
  expect(keyResponse.ok()).toBe(true)

  await page.goto(`/dashboard/ai/providers/${providerId}`)
  await expect(page.getByRole("heading", { name: "Kenari" })).toBeVisible()
  const providerBack = await page.getByRole("button", { name: "Providers", exact: true }).boundingBox()
  const providerHeading = await page.getByRole("heading", { name: "Kenari" }).boundingBox()
  expect(providerBack).not.toBeNull()
  expect(providerHeading).not.toBeNull()
  const providerGap = providerHeading!.y - (providerBack!.y + providerBack!.height)
  const view = page.getByRole("button", { name: "View account for Production key" })
  await expect(view).toBeVisible()
  await page.getByRole("row").filter({ hasText: "Production key" }).getByText("Enabled", { exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/dashboard/ai/providers/${providerId}/api-keys/`))
  await expect(page.getByRole("heading", { name: "Production key" })).toBeVisible()
  const keyBack = await page.getByRole("button", { name: "Back to provider" }).boundingBox()
  const keyHeading = await page.getByRole("heading", { name: "Production key" }).boundingBox()
  expect(keyBack).not.toBeNull()
  expect(keyHeading).not.toBeNull()
  expect(keyHeading!.y - (keyBack!.y + keyBack!.height)).toBe(providerGap)
  await expect(page.getByText("Account data visible to this key. Other keys from the same account can show the same figures.")).toHaveCount(0)
  await expect(page.getByRole("heading", { name: "Account overview" })).toBeVisible()
  await expect(page.getByText("Available balance")).toBeVisible()
  await expect(page.getByText("Plan limits")).toBeVisible()
  await expect(page.getByLabel("Account overview").getByText("Usage", { exact: true })).toBeVisible()
  await expect(page.getByRole("progressbar")).toHaveCount(2)
  await expect(page.getByText("kn-e2e-test-secret")).toHaveCount(0)
  await expect(page.getByText("Preview data")).toHaveCount(0)
})

test("browser navigation keeps each key page isolated", async ({ page }) => {
  const headers = { "x-rawroute-workspace-id": "default" }
  const suffix = String(Date.now())
  const created = await page.request.post("/api/admin/providers", { headers, data: { provider: { name: `Kenari ${suffix}`, prefix: `kenari-${suffix}`, baseUrl: "https://kenari.id/v1", protocol: "openai-chat", authType: "bearer" } } })
  expect(created.ok()).toBe(true)
  const { providerId } = await created.json()
  const firstKey = "kn-first-should-map-first"
  const secondKey = "kn-second-e2e"
  for (const [name, key] of [["First key", firstKey], ["Second key", secondKey]] as const) {
    const response = await page.request.post(`/api/admin/providers/${providerId}/api-keys`, { headers, data: { providerApiKey: { name, key } } })
    expect(response.ok()).toBe(true)
  }

  await page.goto(`/dashboard/ai/providers/${providerId}`)
  await page.getByRole("button", { name: "View account for First key" }).click()
  await expect(page.getByRole("heading", { name: "First key" })).toBeVisible()
  await expect(page.getByText("Indie")).toBeVisible()
  await expect(page.getByText("Rp 5").first()).toBeVisible()

  await page.goBack()
  await expect(page.getByRole("heading", { name: `Kenari ${suffix}` })).toBeVisible()
  await page.getByRole("button", { name: "View account for Second key" }).click()
  await expect(page.getByRole("heading", { name: "Second key" })).toBeVisible()
  await expect(page.getByRole("heading", { name: "First key" })).toHaveCount(0)
  await expect(page.getByText("Indie-e2e-1")).toBeVisible()
  await expect(page.getByText("Rp 6").first()).toBeVisible()
  await expect(page.getByText("Indie", { exact: true })).toHaveCount(0)

  await page.reload()
  await expect(page.getByRole("heading", { name: "Second key" })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole("heading", { name: `Kenari ${suffix}` })).toBeVisible()
})

test("provider API key account route falls back to actual skeleton then data", async ({ page }) => {
  const headers = { "x-rawroute-workspace-id": "default" }
  const suffix = `skeleton-${Date.now()}`
  const created = await page.request.post("/api/admin/providers", { headers, data: { provider: { name: "Kenari skeleton", prefix: suffix, baseUrl: "https://kenari.id/v1", protocol: "openai-chat", authType: "bearer" } } })
  expect(created.ok()).toBe(true)
  const { providerId } = await created.json()
  const keyResponse = await page.request.post(`/api/admin/providers/${providerId}/api-keys`, { headers, data: { providerApiKey: { name: "Skeleton key", key: "kn-skeleton-secret" } } })
  expect(keyResponse.ok()).toBe(true)
  const apiKeys = (await (await page.request.get(`/api/admin/providers/${providerId}`, { headers })).json()).apiKeys
  const keyId = apiKeys[0].id
  const accountUrl = `/dashboard/ai/providers/${providerId}/api-keys/${keyId}`

  let resolveAccount: ((value: void) => void) | undefined
  const accountHeld = new Promise<void>((resolve) => { resolveAccount = resolve })
  let accountCalls = 0
  await page.route(`**/api/admin/providers/${providerId}/api-keys/${keyId}/account`, async (route) => {
    accountCalls += 1
    await accountHeld
    await route.continue()
  })
  await page.goto(accountUrl, { waitUntil: "domcontentloaded" })
  await expect(page.locator('[data-slot="dashboard-content-skeleton"][data-variant="provider-key-detail"]')).toBeVisible()
  await expect.poll(() => accountCalls).toBe(1)
  resolveAccount?.()
  await expect(page.getByRole("heading", { name: "Skeleton key" })).toBeVisible()
  await expect(page.getByRole("heading", { name: "Account overview" })).toBeVisible()
  await expect(page.locator('[data-slot="dashboard-content-skeleton"][data-variant="provider-key-detail"]')).toHaveCount(0)
  await page.unroute(`**/api/admin/providers/${providerId}/api-keys/${keyId}/account`)

  let releaseRefresh: (() => void) | undefined
  const refreshHeld = new Promise<void>((resolve) => { releaseRefresh = resolve })
  await page.route(`**/api/admin/providers/${providerId}/api-keys/${keyId}/account`, async (route) => {
    await refreshHeld
    await route.continue()
  })
  await page.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(page.getByText("Refreshing data...", { exact: true })).toHaveCount(3)
  await expect(page.getByText("Available balance")).toBeVisible()
  await expect(page.locator('[data-slot="dashboard-content-skeleton"][data-variant="provider-key-detail"]')).toHaveCount(0)
  releaseRefresh?.()
  await expect(page.getByText("Refreshing data...", { exact: true })).toHaveCount(0)
  await page.unroute(`**/api/admin/providers/${providerId}/api-keys/${keyId}/account`)
})

test("same-ID replacement while old request is held issues a fresh request", async ({ page }) => {
  const headers = { "x-rawroute-workspace-id": "default" }
  const suffix = `hats-${Date.now()}`
  const created = await page.request.post("/api/admin/providers", { headers, data: { provider: { name: `Kenari ${suffix}`, prefix: suffix, baseUrl: "https://kenari.id/v1", protocol: "openai-chat", authType: "bearer" } } })
  expect(created.ok()).toBe(true)
  const { providerId } = await created.json()
  const keyResponse = await page.request.post(`/api/admin/providers/${providerId}/api-keys`, { headers, data: { providerApiKey: { name: "Replace in flight", key: "kn-first-should-map-first" } } })
  expect(keyResponse.ok()).toBe(true)
  const apiKeys = (await (await page.request.get(`/api/admin/providers/${providerId}`, { headers })).json()).apiKeys
  const keyId = apiKeys[0].id
  const accountUrl = `/dashboard/ai/providers/${providerId}/api-keys/${keyId}`
  const accountPattern = `**/api/admin/providers/${providerId}/api-keys/${keyId}/account`

  let accountCalls = 0
  const gatedAccountCalls: Array<() => void> = []
  await page.route(accountPattern, async (route) => {
    const call = accountCalls + 1
    accountCalls = call
    const release = route.continue.bind(route)
    if (call === 1) {
      await new Promise<void>((resolve) => gatedAccountCalls.push(resolve))
    }
    await release()
  })
  await page.goto(accountUrl)
  await expect(page.locator('[data-slot="dashboard-content-skeleton"][data-variant="provider-key-detail"]')).toBeVisible()
  await expect.poll(() => accountCalls).toBe(1)

  await page.goto(`/dashboard/ai/providers/${providerId}`)
  await expect(page.getByRole("heading", { name: `Kenari ${suffix}` })).toBeVisible()
  await page.getByRole("button", { name: "Edit Replace in flight" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.locator("input[name='key']").fill("kn-replaced-secret")
  await dialog.getByRole("button", { name: "Update API key" }).click()
  await expect(page.getByRole("button", { name: "View account for Replace in flight" })).toBeVisible()

  await page.getByRole("button", { name: "View account for Replace in flight" }).click()
  await expect.poll(() => accountCalls).toBe(2)
  await expect(page.getByText("Indie-e2e-3")).toBeVisible()
  await expect(page.getByText("Rp 8").first()).toBeVisible()
  gatedAccountCalls.forEach((release) => release())
  await expect(page.getByText("Indie-e2e-3")).toBeVisible()
  await page.unroute(accountPattern)
})

test("same-ID deletion clears cached account page in the browser", async ({ page }) => {
  const headers = { "x-rawroute-workspace-id": "default" }
  const suffix = `delete-cache-${Date.now()}`
  const created = await page.request.post("/api/admin/providers", { headers, data: { provider: { name: "Kenari delete cache", prefix: suffix, baseUrl: "https://kenari.id/v1", protocol: "openai-chat", authType: "bearer" } } })
  expect(created.ok()).toBe(true)
  const { providerId } = await created.json()
  const keyResponse = await page.request.post(`/api/admin/providers/${providerId}/api-keys`, { headers, data: { providerApiKey: { name: "Replace key", key: "kn-delete-cache" } } })
  expect(keyResponse.ok()).toBe(true)
  const apiKeys = (await (await page.request.get(`/api/admin/providers/${providerId}`, { headers })).json()).apiKeys
  const keyId = apiKeys[0].id
  const accountUrl = `/dashboard/ai/providers/${providerId}/api-keys/${keyId}`

  await page.goto(`/dashboard/ai/providers/${providerId}`)
  await page.getByRole("button", { name: "View account for Replace key" }).click()
  await expect(page.getByRole("heading", { name: "Replace key" })).toBeVisible()
  await page.getByRole("button", { name: "Back to provider" }).click()
  await page.getByRole("button", { name: "Delete Replace key?" }).first().click()
  await page.getByRole("alertdialog", { name: "Delete Replace key?" }).getByRole("button", { name: "Delete" }).click()
  await expect(page.getByRole("button", { name: "View account for Replace key" })).toHaveCount(0)
  const remaining = (await (await page.request.get(`/api/admin/providers/${providerId}`, { headers })).json()).apiKeys
  expect(remaining).toHaveLength(0)
  await page.goto(accountUrl)
  await expect(page.getByText("API key not found")).toBeVisible()
})

test("provider API key account page stays usable at mobile width", async ({ page }) => {
  const headers = { "x-rawroute-workspace-id": "default" }
  const suffix = `mobile-${Date.now()}`
  const created = await page.request.post("/api/admin/providers", { headers, data: { provider: { name: "Kenari mobile", prefix: suffix, baseUrl: "https://kenari.id/v1", protocol: "openai-chat", authType: "bearer" } } })
  expect(created.ok()).toBe(true)
  const { providerId } = await created.json()
  const keyResponse = await page.request.post(`/api/admin/providers/${providerId}/api-keys`, { headers, data: { providerApiKey: { name: "Mobile key", key: "kn-mobile-secret" } } })
  expect(keyResponse.ok()).toBe(true)
  const apiKeys = (await (await page.request.get(`/api/admin/providers/${providerId}`, { headers })).json()).apiKeys
  const keyId = apiKeys[0].id

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/dashboard/ai/providers/${providerId}/api-keys/${keyId}`)
  await expect(page.getByRole("heading", { name: "Mobile key" })).toBeVisible()
  await expect(page.getByRole("heading", { name: "Account overview" })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
  await page.getByRole("button", { name: "Refresh" }).click()
  await expect(page.getByRole("heading", { name: "Mobile key" })).toBeVisible()
})

test("percentage-only account refresh handles upstream rejection and transient dashboard errors", async ({ page }) => {
  const headers = { "x-rawroute-workspace-id": "default" }
  const created = await page.request.post("/api/admin/providers", { headers, data: { provider: { name: "Token Harbor", prefix: `harbor-${Date.now()}`, baseUrl: "https://tokenharbor.ai/v1", protocol: "anthropic-messages", authType: "x-api-key" } } })
  expect(created.ok()).toBe(true)
  const { providerId } = await created.json()
  const key = await page.request.post(`/api/admin/providers/${providerId}/api-keys`, { headers, data: { providerApiKey: { name: "Harbor key", key: "harbor-browser-test" } } })
  expect(key.ok()).toBe(true)
  const apiKeys = (await (await page.request.get(`/api/admin/providers/${providerId}`, { headers })).json()).apiKeys
  const keyId = apiKeys[0].id
  const pattern = `**/api/admin/providers/${providerId}/api-keys/${keyId}/account`
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/dashboard/ai/providers/${providerId}/api-keys/${keyId}`)
  await expect(page.getByText("100% used")).toBeVisible()
  await expect(page.getByText("Allowance exhausted")).toHaveCount(0)
  await expect(page.getByText("Available balance")).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)

  let release: (() => void) | undefined
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(pattern, async route => { await held; await route.continue() })
  await page.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(page.getByText("Refreshing data...", { exact: true })).toHaveCount(1)
  await expect(page.getByText("100% used")).toBeVisible()
  const result = page.waitForResponse(response => response.url().endsWith(`/api-keys/${keyId}/account`))
  release?.()
  expect((await result).status()).toBe(200)
  expect((await (await result).json()).status).toBe("error")
  await expect(page.getByText("100% used")).toHaveCount(0)
  await expect(page.getByText("Token Harbor denied access. Verify the account email and try again.")).toBeVisible()
  await expect(page.getByRole("heading", { name: "Harbor key" })).toBeVisible()
  await expect(page.getByRole("button", { name: "Back to provider" })).toBeVisible()
  await page.unroute(pattern)

  await page.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(page.getByText("100% used")).toBeVisible()
  await page.route(pattern, route => route.fulfill({ status: 503, json: { error: { message: "Temporary failure" } } }))
  await page.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(page.getByText("Account refresh failed. Try again.")).toBeVisible()
  await expect(page.getByText("100% used")).toHaveCount(0)
  await expect(page.getByRole("heading", { name: "Harbor key" })).toBeVisible()
  await expect(page.getByRole("button", { name: "Back to provider" })).toBeVisible()
  await page.unroute(pattern)
  await page.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(page.getByText("100% used")).toBeVisible()
})

test("a custom URL waits for confirmation and only exposes the private offer on the detail page", async ({ page }) => {
  const confirmation = { id: "bynara", hostname: "router.bynara.id", revision: "opaque-revision" }
  let sends = 0
  await page.route("**/api/admin/providers/custom/api-keys/selected/account", async route => {
    const base = { apiKey: { id: "selected", name: "Selected key" }, provider: { id: "custom" } }
    if (route.request().method() === "GET") return route.fulfill({ json: { ...base, status: "unsupported", confirmation } })
    expect(route.request().method()).toBe("POST")
    expect(route.request().postDataJSON()).toEqual(confirmation)
    sends++
    return route.fulfill({ json: { ...base, status: "supported", account: {
      accessibleModels: ["exact-alias:free"],
      offers: [{ name: "Member deal", models: ["exact-alias:free"], state: "claimable", endsAt: "2099-01-01T00:00:00Z" }],
    }, provenance: { offers: { scope: "account", access: "session" } } } })
  })
  await page.goto("/dashboard/ai/providers/custom/api-keys/selected")
  await expect(page.getByText(/will send this key to router.bynara.id/)).toBeVisible()
  expect(sends).toBe(0)
  await page.getByRole("button", { name: "Send key and read account" }).click()
  await expect(page.getByText("Available to claim")).toBeVisible()
  await expect(page.getByText("Shared account · Private offers")).toBeVisible()
  expect(sends).toBe(1)
  await page.getByText(/Models available to this key/).click()
  await expect(page.getByText("exact-alias:free", { exact: true })).toBeVisible()
})
