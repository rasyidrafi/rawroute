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
