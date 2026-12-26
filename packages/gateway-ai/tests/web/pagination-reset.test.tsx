import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import type { ReactNode } from "react"
import type { Model, Provider, ProviderApiKey } from "../../src/contracts/domain"
import type { RequestLogsPage } from "../../src/contracts/request-logs"

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const { act } = await import("react")
const { createRoot } = await import("react-dom/client")
const { MemoryRouter } = await import("react-router")
const { DashboardApiProvider, DashboardSWRProvider, ShellCompositionProvider } = await import("@rawroute/platform/web")
const { ProviderDetailView } = await import("../../src/web/components/provider-detail-view")
const { RequestLogsView } = await import("../../src/web/components/request-logs-view")

const shellComposition = {
  apps: [],
  defaultLanding: "/dashboard/ai/providers",
  pageForPath: () => undefined,
  renderSkeleton: () => null,
  events: null,
  wrapDashboard: (children: ReactNode) => children,
  availability: {},
  workspaceChanged: () => undefined,
  reportCopy: () => {},
}

let originalFetch: typeof fetch
beforeEach(() => { originalFetch = globalThis.fetch })
afterEach(() => { globalThis.fetch = originalFetch })
afterAll(async () => { await GlobalRegistrator.unregister() })

const createdAt = "2026-11-29T00:00:00.000Z"

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })
}

async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function waitFor(check: () => boolean, message: string) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (check()) return
    await flush()
  }
  throw new Error(message)
}

async function click(target: Element | null | undefined) {
  if (!target) throw new Error("Expected clickable element")
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function setInputValue(input: HTMLInputElement | null | undefined, value: string) {
  if (!input) throw new Error("Expected input element")
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
    input.dispatchEvent(new Event("change", { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function chooseOption(trigger: Element | null | undefined, optionText: string) {
  if (!(trigger instanceof HTMLElement)) throw new Error("Expected select trigger")
  if (trigger.getAttribute("aria-expanded") !== "true") {
    await click(trigger)
    await waitFor(() => trigger.getAttribute("aria-expanded") === "true", `select did not open for ${optionText}`)
  }
  const option = optionByText(optionText)
  if (!option) throw new Error(`option ${optionText} did not appear`)
  // Base UI commits item presses on click only after a pointerdown highlights the row.
  await act(async () => {
    option.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse" }))
    option.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function optionByText(text: string) {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((option) => option.textContent?.trim() === text)
}

function buttonWithText(scope: ParentNode, text: string) {
  return Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim() === text)
}

function buttonByLabel(scope: ParentNode, label: string) {
  return scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
}

function makeProvider(id = "prov", prefix = "prov"): Provider {
  return {
    id,
    name: "Test Provider",
    prefix,
    baseUrl: "https://example.com/v1",
    protocol: "openai-chat",
    authType: "bearer",
    headers: {},
    enabled: true,
    createdAt,
    apiKeyCount: 0,
    enabledApiKeyCount: 0,
    modelCount: 0,
    enabledModelCount: 0,
  }
}

function makeModels(count: number, prefix = "prov", source: Model["source"] = "discovered"): Model[] {
  return Array.from({ length: count }, (_, index) => {
    const num = String(index + 1).padStart(2, "0")
    return {
      id: `${prefix}-m${num}`,
      providerId: prefix === "codex" ? "codex" : "prov",
      name: `Model ${num}`,
      gatewayModelId: `${prefix}/model-${num}`,
      upstreamModel: `upstream-${num}`,
      source,
      enabled: true,
      createdAt,
    }
  })
}

function renderWithProviders(element: ReactNode) {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  return {
    container,
    mount: () => act(async () => {
      root.render(
        <MemoryRouter>
          <ShellCompositionProvider value={shellComposition}>
            <DashboardApiProvider workspaceId="default">
              <DashboardSWRProvider>{element}</DashboardSWRProvider>
            </DashboardApiProvider>
          </ShellCompositionProvider>
        </MemoryRouter>,
      )
    }),
    unmount: async () => {
      await act(async () => { root.unmount() })
      container.remove()
    },
  }
}

test("provider selection spans pages and searches clear it", async () => {
  const models = makeModels(100).reverse()
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    switch (String(input)) {
      case "/api/admin/providers?accountAdapters=1": return json([])
      case "/api/admin/providers/prov": return json({ provider: makeProvider(), apiKeys: [], models })
      case "/api/admin/providers/prov/catalog": return json({ providers: [], link: null })
      case "/api/admin/model-pricing/jobs?providerId=prov": return json({ jobs: [] })
      default: return json({}, 500)
    }
  }) as typeof fetch
  const view = renderWithProviders(<ProviderDetailView providerId="prov" />)
  await view.mount()
  const select = (name: string) => view.container.querySelector(`[aria-label="Select ${name}"]`)
  await waitFor(() => Boolean(select("Model 01")), "models did not load")
  await click(select("Model 01"))
  await click(buttonWithText(view.container.querySelector('nav[aria-label="Model pagination"]')!, "Next"))
  await click(select("all visible models"))
  expect(view.container.textContent).toContain("26 of 100 selected")
  await click(buttonWithText(view.container, "Select all 100 matching models"))
  expect(view.container.textContent).toContain("100 of 100 selected")
  await setInputValue(view.container.querySelector<HTMLInputElement>('input[aria-label="Search provider models"]'), "UPSTREAM-100")
  expect(view.container.textContent).not.toContain("100 of 100 selected")
  expect(select("Model 100")?.getAttribute("aria-checked")).toBe("false")
  await view.unmount()
})

test("provider models return to page 1 on toggle, bulk toggle, delete, add, search, and filters", async () => {
  const provider = makeProvider()
  const custom: Model = {
    id: "prov-custom", providerId: "prov", name: "ZZ Custom", gatewayModelId: "prov/custom",
    upstreamModel: "custom", source: "custom", enabled: true, createdAt,
  }
  let models: Model[] = [...makeModels(26), custom]

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    if (method === "GET" && url === "/api/admin/providers?accountAdapters=1") return json([])
    if (method === "GET" && url === "/api/admin/providers/prov") return json({ provider, apiKeys: [], models })
    if (method === "GET" && url === "/api/admin/providers/prov/catalog") return json({ providers: [], link: null })
    if (method === "GET" && url === "/api/admin/model-pricing/jobs?providerId=prov") return json({ jobs: [] })
    if (method === "POST" && url === "/api/admin/providers/prov/models") {
      const { model } = JSON.parse(String(init?.body)) as { model: { originalId: string; enabled: boolean } }
      models = models.map((item) => item.id === model.originalId ? { ...item, enabled: model.enabled } : item)
      return json({ ok: true })
    }
    if (method === "POST" && url === "/api/admin/providers/prov/catalog") {
      const body = JSON.parse(String(init?.body)) as { action: string; ids: string[]; enabled: boolean }
      if (body.action === "toggle") {
        const ids = new Set(body.ids)
        models = models.map((item) => ids.has(item.id) ? { ...item, enabled: body.enabled } : item)
      }
      return json({ ok: true })
    }
    if (method === "DELETE" && url.startsWith("/api/admin/providers/prov/models/")) {
      const id = decodeURIComponent(url.split("/").pop()!)
      models = models.filter((item) => item.id !== id)
      return json({ ok: true })
    }
    if (method === "POST" && url === "/api/admin/model-editor") {
      const { identity } = JSON.parse(String(init?.body)) as { identity: { name: string; gatewayModelId: string; upstreamModel: string } }
      models = [...models, {
        id: "prov-new", providerId: "prov", name: identity.name, gatewayModelId: identity.gatewayModelId,
        upstreamModel: identity.upstreamModel, source: "custom", enabled: true, createdAt,
      }]
      return json({ ok: true })
    }
    return json({ error: { message: `Unexpected ${method} ${url}` } }, 500)
  }) as typeof fetch

  const view = renderWithProviders(<ProviderDetailView providerId="prov" />)
  await view.mount()

  const pager = () => view.container.querySelector<HTMLElement>('nav[aria-label="Model pagination"]')!
  await waitFor(() => Boolean(pager()?.textContent?.includes("1–25 of 27 models")), "provider models did not load")

  // Single-row disable returns to page 1.
  await click(buttonWithText(pager(), "Next"))
  await waitFor(() => Boolean(pager().textContent?.includes("26–27 of 27 models")), "did not advance to page 2")
  await click(buttonByLabel(view.container, "Disable Model 26"))
  await waitFor(() => Boolean(pager().textContent?.includes("1–25 of 27 models")), "single-row disable did not return to page 1")

  // Status filter returns to page 1.
  await chooseOption(view.container.querySelector<HTMLElement>('[aria-label="Filter by status"]'), "Disabled")
  await waitFor(() => Boolean(pager().textContent?.includes("1–1 of 1 models")), "status filter did not return to page 1")
  await chooseOption(view.container.querySelector<HTMLElement>('[aria-label="Filter by status"]'), "All statuses")
  await waitFor(() => Boolean(pager().textContent?.includes("1–25 of 27 models")), "status filter did not reset")

  // Bulk enable returns to page 1.
  await click(buttonWithText(pager(), "Next"))
  await waitFor(() => Boolean(pager().textContent?.includes("26–27 of 27 models")), "did not advance to page 2 before bulk enable")
  await click(view.container.querySelector<HTMLButtonElement>('[aria-label="Select Model 26"]'))
  await click(buttonWithText(view.container, "Enable selected (1)"))
  await waitFor(() => Boolean(pager().textContent?.includes("1–25 of 27 models")), "bulk enable did not return to page 1")

  // Search returns to page 1.
  await click(buttonWithText(pager(), "Next"))
  await waitFor(() => Boolean(pager().textContent?.includes("26–27 of 27 models")), "did not advance to page 2 before search")
  await setInputValue(view.container.querySelector<HTMLInputElement>('input[aria-label="Search provider models"]'), "Model 26")
  await waitFor(() => Boolean(pager().textContent?.includes("1–1 of 1 models")), "search did not return to page 1")
  await setInputValue(view.container.querySelector<HTMLInputElement>('input[aria-label="Search provider models"]'), "")
  await waitFor(() => Boolean(pager().textContent?.includes("1–25 of 27 models")), "clearing search did not show all models")

  // Source filter returns to page 1.
  await click(buttonWithText(pager(), "Next"))
  await waitFor(() => Boolean(pager().textContent?.includes("26–27 of 27 models")), "did not advance to page 2 before source filter")
  const sourceTrigger = view.container.querySelector<HTMLElement>('[aria-label="Filter by source"]')!
  await chooseOption(sourceTrigger, "Custom")
  await waitFor(() => Boolean(pager().textContent?.includes("1–25 of 27 models")), "source filter did not return to page 1")
  expect(sourceTrigger.textContent).toContain("Custom")
  await chooseOption(sourceTrigger, "All sources")
  await waitFor(() => Boolean(pager().textContent?.includes("1–25 of 27 models")), "source filter did not reset")

  // Delete returns to page 1.
  await click(buttonWithText(pager(), "Next"))
  await waitFor(() => Boolean(pager().textContent?.includes("26–27 of 27 models")), "did not advance to page 2 before delete")
  await click(buttonByLabel(view.container, "Delete ZZ Custom?"))
  await waitFor(() => Boolean(document.querySelector('[data-slot="alert-dialog-content"]')), "delete dialog did not open")
  await click(buttonWithText(document.querySelector('[data-slot="alert-dialog-content"]')!, "Delete"))
  await waitFor(() => Boolean(pager().textContent?.includes("1–25 of 26 models")), "deleting a model did not return to page 1")

  // Add returns to page 1.
  await click(buttonWithText(pager(), "Next"))
  await waitFor(() => Boolean(pager().textContent?.includes("26–26 of 26 models")), "did not advance to page 2 before add")
  await click(buttonWithText(view.container, "Add model"))
  await waitFor(() => Boolean(document.querySelector('[data-slot="dialog-content"]')), "add model dialog did not open")
  const dialog = document.querySelector('[data-slot="dialog-content"]')!
  await setInputValue(dialog.querySelector<HTMLInputElement>('input[aria-label="Model name"]'), "Added Model")
  await setInputValue(dialog.querySelector<HTMLInputElement>('input[placeholder="fast"]'), "added")
  await setInputValue(dialog.querySelector<HTMLInputElement>('input[placeholder="gpt-4.1-mini"]'), "added-upstream")
  await click(buttonWithText(dialog, "Save"))
  await waitFor(() => Boolean(pager().textContent?.includes("1–25 of 27 models")), "adding a model did not return to page 1")

  await view.unmount()
})

test("codex refresh returns to page 1 while background refreshes keep the page", async () => {
  const provider = makeProvider("codex", "codex")
  const account: ProviderApiKey = {
    id: "codex-account", providerId: "codex", name: "Codex account", key: "", credentialKind: "codex-oauth",
    enabled: true, createdAt,
  }
  let models = makeModels(27, "codex")

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    if (method === "GET" && url === "/api/admin/providers?accountAdapters=1") return json([])
    if (method === "GET" && url === "/api/admin/oauth-providers/usage") return json({ accounts: {} })
    if (method === "GET" && url === "/api/admin/oauth-providers/auto-redeem/settings") return json({ settings: { expiryEnabled: true, weeklyExhaustionEnabled: false }, accounts: {} })
    if (method === "GET" && url === "/api/admin/providers/codex") return json({ provider, apiKeys: [account], models })
    if (method === "GET" && url === "/api/admin/model-pricing/jobs?providerId=codex") return json({ jobs: [] })
    if (method === "POST" && url === "/api/admin/providers/codex/models/refresh") return json({ added: 0, skipped: 0 })
    return json({ error: { message: `Unexpected ${method} ${url}` } }, 500)
  }) as typeof fetch

  const view = renderWithProviders(<ProviderDetailView providerId="codex" />)
  await view.mount()

  const pager = () => view.container.querySelector<HTMLElement>('nav[aria-label="Model pagination"]')!
  await waitFor(() => Boolean(pager()?.textContent?.includes("1–25 of 27 models")), "codex models did not load")
  await click(buttonWithText(pager(), "Next"))
  await waitFor(() => Boolean(pager().textContent?.includes("26–27 of 27 models")), "did not advance to page 2")

  // A background refresh with identical content keeps the current page.
  models = models.map((item) => ({ ...item }))
  await view.mount()
  await flush()
  expect(pager().textContent).toContain("26–27 of 27 models")

  // An explicit Refresh models returns to page 1.
  await click(buttonWithText(view.container, "Refresh models"))
  await waitFor(() => Boolean(pager().textContent?.includes("1–25 of 27 models")), "Refresh models did not return to page 1")

  await view.unmount()
})

test("request logs return to page 1 on refresh and filter changes", async () => {
  const at = "2026-11-29T00:00:00.000Z"
  const makeEvents = (count: number, prefix: string): RequestLogsPage["events"] => Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`,
    gatewayKeyId: "k1",
    keyName: "Key 1",
    gatewayModelId: "prov/model",
    modelName: `${prefix} ${i}`,
    protocol: "openai-chat",
    startedAt: at,
    completedAt: at,
    durationMs: 25,
    status: 200,
    usageAvailable: true,
    usageCompleteness: "complete",
    totalTokens: 10,
    inputTokens: 5,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 5,
    pricingConfidence: "exact",
    costMicros: 1,
  }))

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith("/api/admin/request-logs?")) {
      const params = new URL(url, "http://localhost").searchParams
      const cursor = params.get("cursor")
      const empty = params.get("status") === "failed"
      return json({
        events: empty ? [] : makeEvents(cursor ? 2 : 25, cursor ? "older" : "latest"),
        models: [{ id: "prov/model", name: "Model", provider: "Provider" }],
        keys: [{ id: "k1", name: "Key 1" }],
        from: params.get("from"),
        to: params.get("to"),
        nextCursor: cursor || empty ? null : "cursor-2",
      })
    }
    return json({ error: { message: `Unexpected ${url}` } }, 500)
  }) as typeof fetch

  const view = renderWithProviders(<RequestLogsView />)
  await view.mount()

  const pager = () => view.container.querySelector<HTMLElement>('nav[aria-label="Request pagination"]')!
  await waitFor(() => Boolean(pager()?.textContent?.includes("1–25 requests")), "request logs did not load")

  // Refresh returns to page 1.
  await click(buttonWithText(pager(), "Next"))
  await waitFor(() => Boolean(pager().textContent?.includes("26–27 requests")), "request logs did not advance to page 2")
  await click(buttonWithText(view.container, "Refresh"))
  await waitFor(() => Boolean(pager().textContent?.includes("1–25 requests")), "Refresh did not return to page 1")

  // Status filter returns to page 1.
  await click(buttonWithText(pager(), "Next"))
  await waitFor(() => Boolean(pager().textContent?.includes("26–27 requests")), "request logs did not advance to page 2 before status filter")
  await chooseOption(view.container.querySelector<HTMLElement>('[aria-label="Status"]'), "Failed")
  await waitFor(() => Boolean(pager().textContent?.includes("0 requests")), "status filter did not return to page 1")

  // Date range filter returns to page 1.
  await chooseOption(view.container.querySelector<HTMLElement>('[aria-label="Status"]'), "All statuses")
  await waitFor(() => Boolean(pager().textContent?.includes("1–25 requests")), "status filter did not reset")
  await click(buttonWithText(pager(), "Next"))
  await waitFor(() => Boolean(pager().textContent?.includes("26–27 requests")), "request logs did not advance to page 2 before date range")
  await chooseOption(view.container.querySelector<HTMLElement>('[aria-label="Date range"]'), "Last 7 days")
  await waitFor(() => Boolean(pager().textContent?.includes("1–25 requests")), "date range filter did not return to page 1")

  await view.unmount()
})
