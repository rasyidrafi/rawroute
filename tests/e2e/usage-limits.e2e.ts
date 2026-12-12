import { expect, test } from "./authenticated.fixture"

test("Usage & Limits follows Bridge availability and reports configured keys", async ({ page }) => {
  const headers = { "x-rawroute-workspace-id": "default" }
  const created = await page.request.post("/api/admin/providers", { headers, data: { provider: {
    name: "Usage provider", prefix: "usage-provider", baseUrl: "https://kenari.id/v1", protocol: "openai-chat", authType: "bearer",
  } } })
  const { providerId } = await created.json()
  const key = await page.request.post(`/api/admin/providers/${providerId}/api-keys`, { headers, data: { providerApiKey: { name: "Weekly test key", key: "kn-usage-test-secret" } } })
  expect(key.ok()).toBe(true)
  await page.goto("/dashboard/ai/providers")
  const menu = page.getByRole("link", { name: "Usage & Limits" })
  const response = page.waitForResponse("**/api/admin/providers?usageLimits=1")
  await menu.click()
  expect(await (await response).text()).not.toContain("kn-usage-test-secret")
  const row = page.getByRole("row").filter({ hasText: "Weekly test key" })
  await expect(row).toContainText("Shared account")
  await expect(row).toContainText("Rp 12,000")
  await expect(row.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "16")
  await page.route("**/api/admin/providers?accountAdapters=1", route => route.fulfill({ json: [] }))
  await page.goto("/dashboard/ai/providers")
  await expect(page.getByRole("button", { name: "Add provider" })).toBeVisible()
  await expect(menu).toHaveCount(0)
})

test("monthly totals include only compatible key budgets", async ({ page }) => {
  const details = [92, 32, 10].map((used, index) => ({
    provider: { id: "openrouter", name: "OpenRouter" }, apiKey: { id: String(index), name: `Key ${index}` },
    status: "supported", sectionErrors: [], account: { windows: [{
      label: index === 2 ? "Key budget (daily)" : "Key budget (monthly)",
      amounts: { used, limit: 100, unit: "USD" }, percent: used, used: `${used} USD`, limit: "100 USD",
    }] },
  }))
  await page.route("**/api/admin/providers?usageLimits=1", route => route.fulfill({ json: { available: true, details } }))
  await page.goto("/dashboard/ai/usage-limits")
  await expect(page.getByText("$124.00", { exact: true })).toBeVisible()
  await expect(page.getByText("$76.00", { exact: true })).toBeVisible()
  await expect(page.getByText("1 key", { exact: true })).toBeVisible()
})
