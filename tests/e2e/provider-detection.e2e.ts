import { expect, test } from "@playwright/test"

test("provider detection follows the URL hostname", async ({ page }) => {
  const login = await page.request.post("/api/auth/login", { data: { password: "123456" } })
  expect(login.ok()).toBe(true)
  if ((await (await page.request.get("/api/admin/account")).json()).mustChangePassword) {
    expect((await page.request.post("/api/admin/account/password", { data: { password: "private-password" } })).ok()).toBe(true)
  }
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
