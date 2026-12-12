import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { MemoryRouter } from "react-router"
import type { ProviderAccountDetail } from "../../src/contracts/provider-account"

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

// Base UI resolves layout-effect availability at import time, so DOM globals
// must exist before the dashboard/UI modules are loaded.
const { DashboardApiProvider, DashboardSWRProvider, ShellCompositionProvider } = await import("@rawroute/platform/web")
const { ProviderDetailView } = await import("../../src/web/components/provider-detail-view")
const { ProviderApiKeyDetailContent } = await import("../../src/web/components/provider-api-key-detail-view")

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

function accountDetail(overrides: Partial<ProviderAccountDetail> = {}): ProviderAccountDetail {
  return {
    provider: { id: "provider", name: "Kenari", prefix: "kenari" },
    apiKey: { id: "key", name: "Mounted replace", enabled: true, createdAt },
    sharedAccountNote: "Account data visible to this key. Other keys from the same account can show the same figures.",
    status: "supported",
    account: { plan: "Indie-old", available: "Rp 5", requests: "10", usageWindow: { start: "2026-09-24T00:00:00.000Z", end: "2026-09-26T00:00:00.000Z" } },
    sections: { balance: "success", quota: "success", usage: "success" },
    sectionErrors: [],
    partial: false,
    fetchedAt: "2026-11-29T00:00:00.000Z",
    ...overrides,
  }
}

type MockState = {
  keyName: string
  keyExists: boolean
  detail: ProviderAccountDetail
  accountGets: number
  calls: { method: string; url: string }[]
}

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })
}

function providerResponse(state: MockState) {
  return {
    provider: {
      id: "provider", name: "Kenari", prefix: "kenari", baseUrl: "https://kenari.id/v1", protocol: "openai-chat", authType: "bearer",
      headers: {}, enabled: true, createdAt, apiKeyCount: state.keyExists ? 1 : 0, enabledApiKeyCount: state.keyExists ? 1 : 0, modelCount: 0, enabledModelCount: 0,
    },
    apiKeys: state.keyExists ? [{ id: "key", providerId: "provider", name: state.keyName, key: "__unchanged__", enabled: true, createdAt }] : [],
    models: [],
  }
}

function mockFetch(state: MockState) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    state.calls.push({ method, url })
    if (method === "GET" && url === "/api/admin/providers?accountAdapters=1") return json([{ id: "kenari", name: "Kenari", hostname: "kenari.id", credential: "inference" as const, rules: [{ path: "/v1", protocols: ["openai-chat"], auth: ["bearer"] }] }])
    if (method === "GET" && url === "/api/admin/providers/provider") return json(providerResponse(state))
    if (method === "GET" && url === "/api/admin/model-pricing/jobs?providerId=provider") return json({ jobs: [] })
    if (method === "GET" && url === "/api/admin/providers/provider/api-keys/key/account") {
      state.accountGets += 1
      return state.keyExists ? json(state.detail) : json({ error: { message: "API key not found." } }, 404)
    }
    if (method === "POST" && url === "/api/admin/providers/provider/api-keys") {
      const body = JSON.parse(String(init?.body)) as { providerApiKey: { name: string } }
      state.keyName = body.providerApiKey.name
      state.detail = accountDetail({
        apiKey: { id: "key", name: body.providerApiKey.name, enabled: true, createdAt },
        account: { plan: "Indie-new", available: "Rp 8", requests: "17", usageWindow: { start: "2026-09-24T00:00:00.000Z", end: "2026-09-26T00:00:00.000Z" } },
        fetchedAt: "2026-11-29T01:00:00.000Z",
      })
      return json({ ok: true })
    }
    if (method === "DELETE" && url === "/api/admin/providers/provider/api-keys/key") {
      state.keyExists = false
      return json({ ok: true })
    }
    return json({ error: { message: `Unexpected ${method} ${url}` } }, 500)
  }) as typeof fetch
}

function newState(): MockState {
  return { keyName: "Mounted replace", keyExists: true, detail: accountDetail(), accountGets: 0, calls: [] }
}

async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function waitFor(check: () => boolean, message: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return
    await flush()
  }
  throw new Error(message)
}

function render(container: HTMLElement) {
  const root = createRoot(container)
  const element = <MemoryRouter>
    <ShellCompositionProvider value={shellComposition}>
      <DashboardApiProvider workspaceId="default">
        <DashboardSWRProvider>
          <ProviderDetailView providerId="provider" />
          <ProviderApiKeyDetailContent workspaceId="default" providerId="provider" apiKeyId="key" />
        </DashboardSWRProvider>
      </DashboardApiProvider>
    </ShellCompositionProvider>
  </MemoryRouter>
  return { root, render: () => act(async () => { root.render(element) }) }
}

function buttonByLabel(label: string) {
  return document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
}

function buttonWithText(scope: ParentNode, text: string) {
  return Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim() === text)
}

async function click(target: Element | null | undefined) {
  if (!target) throw new Error("Expected clickable element")
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

test("editing the key through the provider page refreshes the mounted account detail from the same SWR cache", async () => {
  const state = newState()
  mockFetch(state)
  const container = document.createElement("div")
  document.body.append(container)
  const { root, render: mount } = render(container)
  await mount()

  await waitFor(() => Boolean(container.textContent?.includes("Indie-old") && buttonByLabel("Edit Mounted replace")), "provider detail and account detail did not load")
  expect(container.textContent).not.toContain("Account data visible to this key")
  expect(container.textContent).not.toContain("Kenari · Enabled · Added")
  expect(state.accountGets).toBe(1)

  await click(buttonByLabel("Edit Mounted replace"))
  await waitFor(() => Boolean(document.querySelector('[data-slot="dialog-content"]')), "edit dialog did not open")
  const dialog = document.querySelector('[data-slot="dialog-content"]')!
  const nameInput = dialog.querySelector<HTMLInputElement>('input[name="name"]')!
  expect(nameInput.value).toBe("Mounted replace")
  nameInput.value = "Renamed key"
  await click(buttonWithText(dialog, "Update API key"))

  await waitFor(() => Boolean(container.textContent?.includes("Indie-new")), "account detail was not refreshed after the edit")
  expect(state.calls.some((call) => call.method === "POST" && call.url === "/api/admin/providers/provider/api-keys")).toBe(true)
  expect(state.accountGets).toBe(2)
  expect(container.textContent).not.toContain("Indie-old")
  expect(container.textContent).toContain("Renamed key")
  expect(container.isConnected).toBe(true)

  await act(async () => { root.unmount() })
  container.remove()
})

test("deleting the key through the provider page invalidates the mounted account detail", async () => {
  const state = newState()
  mockFetch(state)
  const container = document.createElement("div")
  document.body.append(container)
  const { root, render: mount } = render(container)
  await mount()

  await waitFor(() => Boolean(container.textContent?.includes("Indie-old") && buttonByLabel("Delete Mounted replace?")), "provider detail and account detail did not load")
  expect(state.accountGets).toBe(1)

  await click(buttonByLabel("Delete Mounted replace?"))
  await waitFor(() => Boolean(document.querySelector('[data-slot="alert-dialog-content"]')), "delete confirmation did not open")
  const confirmation = document.querySelector('[data-slot="alert-dialog-content"]')!
  await click(buttonWithText(confirmation, "Delete"))

  await waitFor(() => Boolean(container.textContent?.includes("API key not found")), "account detail was not invalidated after the delete")
  expect(state.calls.some((call) => call.method === "DELETE" && call.url === "/api/admin/providers/provider/api-keys/key")).toBe(true)
  expect(state.accountGets).toBe(2)
  expect(container.textContent).not.toContain("Indie-old")
  expect(container.isConnected).toBe(true)

  await act(async () => { root.unmount() })
  container.remove()
})
