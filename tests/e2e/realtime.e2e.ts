import { expect, test } from "./authenticated.fixture"

test("Realtime shows the active key and only stops after confirmation", async ({ page }) => {
  let active = true
  let stops = 0
  await page.route("**/api/admin/realtime**", async route => {
    if (route.request().method() === "DELETE") {
      expect(new URL(route.request().url()).pathname).toBe("/api/admin/realtime/call-1")
      stops++
      active = false
      return route.fulfill({ json: { ok: true } })
    }
    const now = Date.now()
    return route.fulfill({ json: { now, calls: active ? [{
      id: "call-1", apiKeyId: "key-1", apiKeyName: "My T3", accountName: "Account A", startedAt: now - 125000, status: "active",
    }] : [] } })
  })
  await page.goto("/dashboard/ai/realtime")
  await expect(page.getByRole("row").filter({ hasText: "My T3" })).toContainText("Account A")
  const stop = page.getByRole("button", { name: "Stop call for My T3?" })
  await stop.click()
  await page.getByRole("button", { name: "Cancel" }).click()
  expect(stops).toBe(0)
  await stop.click()
  await page.getByRole("button", { name: "Force stop" }).click()
  await expect(page.getByText("No realtime calls")).toBeVisible()
  expect(stops).toBe(1)
})
