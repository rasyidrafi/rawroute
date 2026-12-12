import { expect, test } from "./authenticated.fixture"

test("provider detection follows the URL hostname", async ({ page }) => {
  await page.goto("/dashboard/ai/providers")
  await page.getByRole("button", { name: "Add provider" }).click()
  const dialog = page.getByRole("dialog")
  const input = dialog.locator('input[name="baseUrl"]')
  const badge = dialog.getByText("Kenari detected")
  for (const url of ["https://kenari.id/v1", "https://api.kenari.id/v1"]) {
    await input.fill(url)
    await expect(badge).toBeVisible()
  }
  for (const url of ["https://kenari.id.example.com", "https://example.com/kenari.id", "not a url"]) {
    await input.fill(url)
    await expect(badge).toHaveCount(0)
  }
})

test("without account adapters the form and key row hide account features", async ({ page }) => {
  await page.route("**/api/admin/providers?accountAdapters=1", route => route.fulfill({ json: [] }))
  const headers = { "x-rawroute-workspace-id": "default" }
  const created = await page.request.post("/api/admin/providers", { headers, data: { provider: { name: "No sidecar", prefix: "sidecar-off", baseUrl: "https://kenari.id/v1", protocol: "openai-chat", authType: "bearer" } } })
  const { providerId } = await created.json()
  await page.request.post(`/api/admin/providers/${providerId}/api-keys`, { headers, data: { providerApiKey: { name: "Offline key", key: "test-offline" } } })
  await page.goto(`/dashboard/ai/providers/${providerId}`)
  await expect(page.getByText("Offline key", { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "View account for Offline key" })).toHaveCount(0)
  await expect(page.getByRole("link", { name: "Offline key" })).toHaveCount(0)
  await page.goto("/dashboard/ai/providers")
  await page.getByRole("button", { name: "Add provider" }).click()
  await page.locator('input[name="baseUrl"]').fill("https://kenari.id/v1")
  await expect(page.getByText("Kenari detected")).toHaveCount(0)
})
