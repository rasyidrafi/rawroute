import type { Page } from "@playwright/test"
import { expect, test } from "./authenticated.fixture"

const names = ["Renewing", "Not renewing", "Free partial", "Usage error"]
const apiKeys = names.map((name, index) => ({
  id: `account-${index}`, name, enabled: true, credentialKind: "codex-oauth",
  createdAt: "2026-01-01T00:00:00Z",
}))
const emptyUsage = { fiveHour: null, weekly: null, fetchedAt: "2026-12-01T00:00:00Z", stale: false }

async function mockCodex(page: Page) {
  await page.route("**/api/admin/providers/codex", route => route.fulfill({ json: {
    provider: { id: "codex", name: "Codex", prefix: "codex", baseUrl: "https://example.test", protocol: "openai-responses", authType: "oauth", enabled: true },
    apiKeys, models: [],
  } }))
  await page.route("**/api/admin/oauth-providers/reset-radar", route => route.fulfill({ json: {
    stale: false, global: { next24: 0, next48: 22, confidence: "medium" },
    combined: { next24: 13, next48: 25, confidence: "low" }, signal: "No active signal",
  } }))
  await page.route("**/api/admin/oauth-providers/auto-redeem/settings", route => route.fulfill({ json: {
    settings: { expiryEnabled: false, weeklyExhaustionEnabled: false }, accounts: {},
  } }))
  await page.route("**/api/admin/oauth-providers/usage", route => route.fulfill({ json: { accounts: {
    "account-0": { ...emptyUsage, planType: "plus", subscription: { plan: "plus", active: true, renews: true, delinquent: false, periodEnd: "2099-01-01T00:00:00Z" } },
    "account-1": { ...emptyUsage, planType: "plus", subscription: { plan: "plus", active: true, renews: false, delinquent: false, periodEnd: "2099-01-01T00:00:00Z" } },
    "account-2": { ...emptyUsage, planType: "free", weekly: { usedPercent: 30, remainingPercent: 70, resetAt: "2099-01-07T00:00:00Z" } },
    "account-3": { ...emptyUsage, error: "Quota check failed. Try again." },
  } } }))
}

test("radar shows readable confidence and links to Codex Reset", async ({ page }) => {
  await mockCodex(page)
  await page.goto("/dashboard/ai/codex-providers")
  const radar = page.getByLabel("Codex reset radar")
  await expect(radar.getByText("Medium confidence", { exact: true })).toBeVisible()
  await expect(radar.getByText("Low confidence", { exact: true })).toBeVisible()
  await expect(radar.getByText("0%", { exact: true })).toBeVisible()
  const link = radar.getByRole("link", { name: "Codex Reset" })
  await expect(link).toHaveAttribute("href", "https://codex-reset.com/")
  await expect(link).toHaveAttribute("target", "_blank")
})

test("renewal estimates are conditional and Free partial usage remains clear", async ({ page }) => {
  await mockCodex(page)
  await page.goto("/dashboard/ai/codex-providers")
  const details = page.getByRole("dialog", { name: "Subscription", exact: true }).and(page.locator("[data-open]"))
  await page.getByRole("button", { name: "View subscription for Renewing" }).click()
  await expect(details).toContainText("Estimated")
  await expect(details).toContainText("If renewal fails")
  await expect(details.locator('time[datetime="2099-01-15T00:00:00.000Z"]')).toBeVisible()
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "View subscription for Not renewing" }).click()
  await expect(details).not.toContainText("Estimated")
  await expect(details).not.toContainText("If renewal fails")
  await page.keyboard.press("Escape")
  const freeRow = page.getByRole("row").filter({ hasText: "Free partial" })
  await expect(freeRow.getByText("Free", { exact: true })).toBeVisible()
  await expect(freeRow.getByText("70%", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "View subscription for Free partial" }).click()
  await expect(details).not.toContainText("5 hour remaining")
  await expect(details).toContainText("Weekly remaining")
  await expect(details).toContainText("70%")
  await expect(details).toContainText("Not applicable")
  await page.keyboard.press("Escape")
  await expect(page.getByRole("row").filter({ hasText: "Usage error" })).toContainText("Quota check failed. Try again.")
})
