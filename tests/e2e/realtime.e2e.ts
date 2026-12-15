import { expect, test } from "./authenticated.fixture"
import type { Page } from "@playwright/test"

const accounts = [
  { id: "account-a", name: "Account A", enabled: true },
  { id: "account-b", name: "Account B", enabled: true },
  { id: "account-disabled", name: "Disabled account", enabled: false },
]
const provider = (apiKeys = accounts) => ({ provider: { id: "codex" }, apiKeys, models: [], realtimeModels: [] })

async function mockPage(page: Page, apiKeys = accounts) {
  await page.route("**/api/admin/providers/codex", route => route.fulfill({ json: provider(apiKeys) }))
  await page.route("**/api/admin/realtime", route => route.fulfill({ json: { now: 0, calls: [] } }))
}

test("Realtime shows the active key and only stops after confirmation", async ({ page }) => {
  await page.route("**/api/admin/providers/codex", route => route.fulfill({ json: provider([]) }))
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
      id: "call-1", model: "skydive", apiKeyId: "key-1", apiKeyName: "My T3", accountName: "Account A", startedAt: now - 125000, status: "active",
    }] : [] } })
  })
  await page.goto("/dashboard/ai/realtime")
  await expect(page.getByRole("row").filter({ hasText: "My T3" })).toContainText("Account A")
  await expect(page.getByText("skydive")).toBeVisible()
  const stop = page.getByRole("button", { name: "Stop call for My T3?" })
  await stop.click()
  await expect(page.getByText(/The app must stop sharing/)).toBeVisible()
  await page.getByRole("button", { name: "Cancel" }).click()
  expect(stops).toBe(0)
  await stop.click()
  await page.getByRole("button", { name: "Force stop" }).click()
  await expect(page.getByText("No realtime calls")).toBeVisible()
  expect(stops).toBe(1)
})

test("empty calling page offers account setup and retains active calls", async ({ page }) => {
  await mockPage(page, [])
  await page.goto("/dashboard/ai/realtime")
  await expect(page.getByText("Connect a Codex account")).toBeVisible()
  await expect(page.getByRole("button", { name: "Add Codex Account" })).toHaveAttribute("href", "/dashboard/ai/codex-providers")
  await expect(page.getByLabel("Account scope")).toHaveCount(0)
  await expect(page.getByText("No realtime calls")).toBeVisible()
})

test("calling cards have clear labels, aligned heights, and a changing app guide", async ({ page }) => {
  await mockPage(page)
  await page.route("**/api/admin/oauth-providers/*/voice", route => route.fulfill({ json: { voice: "arbor", voices: [{ id: "arbor", name: "Arbor" }] } }))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto("/dashboard/ai/realtime")
  await expect(page.getByRole("heading", { name: "Voice & Calling" }).last()).toBeVisible()
  await expect(page.getByLabel("Account scope")).toBeVisible()
  await expect(page.getByLabel("Account voice", { exact: true })).toContainText("Arbor")
  const voice = page.locator('[data-slot="card"]').filter({ hasText: "Account voice" }).first()
  const guide = page.locator('[data-slot="card"]').filter({ hasText: "Connect an app" }).first()
  const voiceBox = await voice.boundingBox()
  const guideBox = await guide.boundingBox()
  expect(voiceBox).not.toBeNull()
  expect(guideBox).not.toBeNull()
  expect(Math.abs(voiceBox!.height - guideBox!.height)).toBeLessThanOrEqual(1)
  await expect(guide.getByText("Codex Live model ID")).toBeVisible()
  await page.getByLabel("Service").click()
  await page.getByRole("option", { name: "Dictation" }).click()
  await expect(guide.getByText("Dictation model ID")).toBeVisible()
  await expect(guide.getByText("codex/codex-transcribe")).toBeVisible()
  await expect(guide.getByText(/\/audio\/transcriptions/)).toBeVisible()
})


test("all accounts uses the singular voice action when one account is enabled", async ({ page }) => {
  await mockPage(page, [accounts[0], accounts[2]])
  await page.route("**/api/admin/oauth-providers/*/voice", route => route.fulfill({ json: { voice: "arbor", voices: [{ id: "arbor", name: "Arbor" }] } }))
  await page.goto("/dashboard/ai/realtime")
  const apply = page.getByRole("button", { name: "Apply to account", exact: true })
  await expect(apply).toBeVisible()
  await expect(apply.locator(".lucide-user-check")).toBeVisible()
})

test("bulk voice save retries only failed enabled accounts and locks scope while saving", async ({ page }) => {
  await mockPage(page)
  const voices = [{ id: "arbor", name: "Arbor" }, { id: "breeze", name: "Breeze" }]
  const current: Record<string, string> = { "account-a": "arbor", "account-b": "arbor" }
  const writes: string[] = []
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route("**/api/admin/oauth-providers/*/voice", async route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2)!
    if (route.request().method() !== "PATCH") return route.fulfill({ json: { voice: current[id], voices } })
    writes.push(id)
    expect(route.request().postDataJSON()).toEqual({ voice: "breeze" })
    if (id === "account-b" && writes.filter(item => item === id).length === 1) {
      await held
      return route.fulfill({ status: 500, json: { error: "Save failed" } })
    }
    current[id] = "breeze"
    return route.fulfill({ json: { voice: "breeze", voices } })
  })
  await page.goto("/dashboard/ai/realtime")
  await page.getByLabel("Account voice", { exact: true }).click()
  await page.getByRole("option", { name: /Breeze/ }).click()
  await page.getByRole("button", { name: "Apply to 2 accounts" }).click()
  try {
    await expect(page.getByLabel("Account scope")).toBeDisabled()
    const apply = page.getByRole("button", { name: "Apply to 2 accounts" })
    await expect(apply).toBeDisabled()
    await expect(apply).toHaveAttribute("aria-busy", "true")
    await expect(apply.locator(".animate-spin")).toBeVisible()
  } finally { release() }
  await expect(page.getByRole("alert").filter({ hasText: "Could not save voice for: Account B" })).toBeVisible()
  await expect(page.locator('[data-sonner-toast][data-type="success"]')).toHaveCount(0)
  await expect(page.getByLabel("Account scope")).toBeEnabled()
  await page.getByRole("button", { name: "Retry account" }).click()
  await expect(page.locator('[data-sonner-toast][data-type="success"]').filter({ hasText: "Voice updated" })).toBeVisible()
  await expect(page.locator('[data-slot="card"]').filter({ hasText: "Account voice" }).getByText("Voice updated")).toHaveCount(0)
  expect(writes.filter(id => id === "account-a")).toHaveLength(1)
  expect(writes.filter(id => id === "account-b")).toHaveLength(2)
  expect(writes).not.toContain("account-disabled")
  await page.getByLabel("Account scope").click()
  await page.getByRole("option", { name: "Account A", exact: true }).click()
  await expect(page.getByRole("button", { name: "Apply to account" })).toBeVisible()
  await expect(page.getByText("Available voices")).toBeVisible()
})

test("provider refresh during a bulk save preserves failed-account retry targets", async ({ page }) => {
  const added = { id: "account-c", name: "Account C", enabled: true }
  const voices = [{ id: "arbor", name: "Arbor" }, { id: "breeze", name: "Breeze" }]
  const current: Record<string, string> = { "account-a": "arbor", "account-b": "arbor", "account-c": "arbor" }
  const writes: string[] = []
  let refreshed = false
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route("**/api/admin/providers/codex", route => route.fulfill({ json: {
    ...provider(refreshed ? [...accounts, added] : accounts),
    models: refreshed ? [] : [{ id: "codex/test-live", enabled: false }],
    realtimeModels: [{ id: "codex/test-live", model: "test-live", name: "Test Live", kind: "live", status: "unverified", reason: "" }],
  } }))
  await page.route("**/api/admin/providers/codex/models", async route => {
    expect(route.request().method()).toBe("POST")
    refreshed = true
    await route.fulfill({ json: { ok: true } })
  })
  await page.route("**/api/admin/realtime", route => route.fulfill({ json: { now: 0, calls: [] } }))
  await page.route("**/api/admin/oauth-providers/*/voice", async route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2)!
    if (route.request().method() !== "PATCH") return route.fulfill({ json: { voice: current[id], voices } })
    writes.push(id)
    expect(route.request().postDataJSON()).toEqual({ voice: "breeze" })
    if (id === "account-b" && writes.filter(item => item === id).length === 1) {
      await held
      return route.fulfill({ status: 500, json: { error: "Save failed" } })
    }
    current[id] = "breeze"
    return route.fulfill({ json: { voice: "breeze", voices } })
  })
  await page.goto("/dashboard/ai/realtime")
  await page.getByLabel("Account voice", { exact: true }).click()
  await page.getByRole("option", { name: /Breeze/ }).click()
  await page.getByRole("button", { name: "Apply to 2 accounts" }).click()
  try {
    await expect.poll(() => writes.length).toBe(2)
    await page.getByRole("button", { name: "Enable", exact: true }).click()
    await expect(page.getByText("Account C", { exact: true })).toBeVisible()
    await expect(page.getByLabel("Account scope")).toBeDisabled()
  } finally { release() }
  await expect(page.getByRole("alert").filter({ hasText: "Could not save voice for: Account B" })).toBeVisible()
  await page.getByRole("button", { name: "Retry account" }).click()
  await expect(page.locator('[data-sonner-toast][data-type="success"]').filter({ hasText: "Voice updated" })).toBeVisible()
  await expect(page.locator('[data-slot="card"]').filter({ hasText: "Account voice" }).getByText("Voice updated")).toHaveCount(0)
  expect(writes.filter(id => id === "account-a")).toHaveLength(1)
  expect(writes.filter(id => id === "account-b")).toHaveLength(2)
  expect(writes).not.toContain("account-c")
  expect(writes).not.toContain("account-disabled")
})

test("calling page shows its route skeleton while provider data loads", async ({ page }) => {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route("**/api/admin/providers/codex", async route => { await held; await route.fulfill({ json: provider([]) }) })
  await page.goto("/dashboard/ai/realtime")
  try {
    await expect(page.getByText("Connect an app")).toBeVisible()
    await expect(page.getByText("Built-in models")).toBeVisible()
    await expect(page.getByText("Connect a Codex account")).toHaveCount(0)
  } finally { release() }
  await expect(page.getByText("Connect a Codex account")).toBeVisible()
})
