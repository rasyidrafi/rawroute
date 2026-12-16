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

test("overview offers four service guides in an equal-height chooser", async ({ page }) => {
  await mockPage(page)
  await page.route("**/api/admin/oauth-providers/*/voice", route => route.fulfill({ json: { voice: "arbor", voices: [{ id: "arbor", name: "Arbor" }] } }))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto("/dashboard/ai/realtime")
  await expect(page.getByRole("heading", { name: "Voice & Calling" }).last()).toBeVisible()
  await expect(page.getByLabel("Account scope")).toBeVisible()
  await expect(page.getByLabel("Account voice", { exact: true })).toContainText("Arbor")
  const voice = page.locator('[data-slot="card"]').filter({ hasText: "Account voice" }).first()
  const chooser = page.locator('[data-slot="card"]').filter({ hasText: "Choose a service" }).first()
  await expect(chooser).toBeVisible()
  await expect(page.getByText("Connect an app")).toHaveCount(0)
  await expect(page.getByText("Session options")).toHaveCount(0)
  await expect(page.getByText("API endpoints", { exact: true })).toHaveCount(0)
  const voiceBox = await voice.boundingBox()
  const chooserBox = await chooser.boundingBox()
  expect(voiceBox).not.toBeNull()
  expect(chooserBox).not.toBeNull()
  expect(Math.abs(voiceBox!.height - chooserBox!.height)).toBeLessThanOrEqual(1)
  const services = [
    ["Realtime Voice", "Build voice apps with realtime models", "/dashboard/ai/realtime/realtime"],
    ["Skydive", "Share a screen for guidance", "/dashboard/ai/realtime/skydive"],
    ["Dictation", "Transcribe live audio or a recording", "/dashboard/ai/realtime/dictation"],
    ["Speech", "Read a message aloud", "/dashboard/ai/realtime/speech"],
  ] as const
  const rowHeights: number[] = []
  for (const [name, tagline, href] of services) {
    const row = chooser.getByRole("link", { name: `Set up ${name}` })
    await expect(row).toHaveAttribute("href", href)
    await expect(row).toContainText(name)
    await expect(row).toContainText(tagline)
    const box = await row.boundingBox()
    expect(box).not.toBeNull()
    rowHeights.push(box!.height)
  }
  for (const height of rowHeights.slice(1)) expect(Math.abs(height - rowHeights[0])).toBeLessThanOrEqual(1)
  // Responsive: the two cards stack on a narrow viewport.
  await page.setViewportSize({ width: 390, height: 1000 })
  const stackedVoice = await voice.boundingBox()
  const stackedChooser = await chooser.boundingBox()
  expect(stackedVoice).not.toBeNull()
  expect(stackedChooser).not.toBeNull()
  expect(stackedChooser!.y).toBeGreaterThan(stackedVoice!.y + stackedVoice!.height - 1)
  expect(Math.abs(stackedVoice!.width - stackedChooser!.width)).toBeLessThanOrEqual(1)
  for (const height of rowHeights) expect(height).toBeGreaterThan(0)
})

test("each service guide opens from the overview, links back, and shows the appropriate call setup", async ({ page }) => {
  await mockPage(page)
  await page.route("**/api/admin/oauth-providers/*/voice", route => route.fulfill({ json: { voice: "arbor", voices: [{ id: "arbor", name: "Arbor" }] } }))
  await page.goto("/dashboard/ai/realtime")
  const guides = [
    { name: "Realtime Voice", path: "/dashboard/ai/realtime/realtime", heading: "Set up Realtime Voice", secret: false, endpoint: "/realtime/calls" },
    { name: "Skydive", path: "/dashboard/ai/realtime/skydive", heading: "Set up Skydive", secret: true, endpoint: "/realtime/calls" },
    { name: "Dictation", path: "/dashboard/ai/realtime/dictation", heading: "Set up Dictation", secret: false, endpoint: "/audio/transcriptions" },
    { name: "Speech", path: "/dashboard/ai/realtime/speech", heading: "Set up Speech", secret: false, endpoint: "/audio/speech" },
  ]
  for (const guide of guides) {
    await page.getByRole("link", { name: `Set up ${guide.name}` }).click()
    await expect(page).toHaveURL(guide.path)
    await expect(page.getByRole("heading", { name: guide.heading })).toBeVisible()
    await expect(page.getByText(guide.endpoint, { exact: false }).first()).toBeVisible()
    if (guide.name === "Dictation") {
      await expect(page.getByText("WS /realtime?intent=transcription", { exact: true })).toBeVisible()
      await page.getByText("View streaming example · Node.js").click()
      const example = page.getByLabel("dictate.mjs example")
      await expect(example).toContainText("gpt-live-transcribe")
      await expect(example).toContainText("conversation.item.input_audio_transcription.delta")
    }
    if (guide.name === "Realtime Voice") {
      await expect(page.getByText("WS /realtime?call_id={call_id}", { exact: true })).toHaveCount(0)
      const server = page.getByLabel("call.mjs example")
      await expect(server).toContainText('body.set("sdp", sdp)')
      await expect(server).toContainText('body.set("session", JSON.stringify(session))')
      await expect(server).not.toContainText('url.searchParams.set("call_id"')
    }
    if (guide.secret) await expect(page.getByText(/client_secrets|client secret/i).first()).toBeVisible()
    else await expect(page.getByText(/client_secrets|client secret/i)).toHaveCount(0)
    await page.getByRole("link", { name: /Back to Voice & Calling/ }).click()
    await expect(page).toHaveURL("/dashboard/ai/realtime")
    await expect(page.getByRole("link", { name: `Set up ${guide.name}` })).toBeVisible()
  }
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
    await expect(page.getByText("Choose a service")).toBeVisible()
    await expect(page.getByText("Built-in models")).toBeVisible()
    await expect(page.getByText("Connect an app")).toHaveCount(0)
    await expect(page.getByText("Connect a Codex account")).toHaveCount(0)
  } finally { release() }
  await expect(page.getByText("Connect a Codex account")).toBeVisible()
})

test("Realtime Voice guide updates limits, examples and endpoints for each model on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/dashboard/ai/realtime/realtime")
  const picker = page.getByRole("combobox", { name: "Model", exact: true })
  await expect(picker).toContainText("GPT Realtime")
  await picker.click()
  await page.getByRole("option", { name: "GPT Realtime Mini", exact: true }).click()
  await expect(picker).toContainText("GPT Realtime Mini")
  await expect(page.locator("pre").first()).toContainText("codex/gpt-realtime-mini")
  await expect(page.getByText("codex/gpt-realtime-mini", { exact: true })).toBeVisible()
  await expect(page.locator("code").filter({ hasText: "realtime?model=codex%2Fgpt-realtime-mini" })).toBeVisible()
  await expect(page.getByText("Uses a separate limit from Codex. Remaining allowance is not available here.")).toBeVisible()
  await expect(page.getByText("Multiple calls per account, subject to upstream limits.")).toBeVisible()
  await picker.click()
  await page.getByRole("option", { name: "GPT Live 1.1 Codex", exact: true }).click()
  await expect(picker).toContainText("GPT Live 1.1 Codex")
  await expect(page.getByText("Uses your Codex usage limits.")).toBeVisible()
  await expect(page.getByText("One active Codex Live call per account.")).toBeVisible()
  await expect(page.getByText(/Direct WebSocket audio and WebRTC data channels are not supported/)).toBeVisible()
  const server = page.getByLabel("call.mjs example")
  await expect(server).toContainText("codex/gpt-live-1.1-codex")
  await expect(server).toContainText("delegate_task")
  await expect(server).toContainText("gpt-4o-mini-transcribe")
  await expect(page.getByText("codex/gpt-live-1.1-codex", { exact: true })).toBeVisible()
  await expect(page.getByText("WS /realtime?model=codex%2Fgpt-realtime-mini")).toHaveCount(0)
  await expect(page.getByText("GET /audio/voices?language=en-US", { exact: true })).toBeVisible()
  await expect(page.getByText("GET · PATCH account voice", { exact: true })).toBeVisible()
  await expect(page.getByText("WS /realtime?call_id={call_id}", { exact: true })).toBeVisible()
  await page.getByText("View delegation example · JavaScript").click()
  const delegate = page.getByLabel("delegate.mjs example")
  await expect(delegate).toContainText("response.done")
  await expect(delegate).toContainText("function_call_output")
  await expect(delegate).toContainText("response.create")
  await expect(delegate).toContainText("input_text")
  await expect(delegate).not.toContainText("response.function_call_arguments.done")
  await page.getByText("View client example · TypeScript").click()
  await expect(page.getByLabel("connect.ts example")).toBeVisible()
  await picker.click()
  await page.getByRole("option", { name: "GPT Realtime Mini", exact: true }).click()
  await expect(page.getByText("Multiple calls per account, subject to upstream limits.")).toBeVisible()
  await expect(page.getByText("One active Codex Live call per account.")).toHaveCount(0)
  await expect(server).toContainText("codex/gpt-realtime-mini")
  await expect(server).not.toContainText("delegate_task")
  await expect(server).not.toContainText('url.searchParams.set("call_id"')
  await expect(page.getByLabel("connect.ts example")).toContainText('peer.createDataChannel("oai-events")')
  await expect(page.getByText("WS /realtime?call_id={call_id}", { exact: true })).toHaveCount(0)
  await expect(page.getByText("View delegation example · JavaScript")).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})
