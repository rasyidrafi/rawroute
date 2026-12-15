import { afterAll, afterEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { DashboardApiProvider } = await import("@rawroute/platform/web/api-context")
const { Toaster, toast } = await import("sonner")
const { AccountVoiceCard } = await import("../../src/web/components/account-voice")

const accounts = [
  { id: "a /1", name: "First", enabled: true },
  { id: "b", name: "Second", enabled: true },
  { id: "off", name: "Disabled", enabled: false },
]
const voices = {
  arbor: { id: "arbor", name: "Arbor", previewUrl: "https://example.test/arbor.mp3" },
  breeze: { id: "breeze", name: "Breeze", previewUrl: "http://example.test/breeze.mp3" },
  cove: { id: "cove", name: "Cove" },
}
const originalFetch = globalThis.fetch
let root: ReturnType<typeof createRoot> | undefined
let container: HTMLDivElement

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  root = undefined
  container?.remove()
  toast.dismiss()
  globalThis.fetch = originalFetch
})
afterAll(async () => { await GlobalRegistrator.unregister() })

function api(options: { failGet?: string; failPatch?: string } = {}) {
  const calls: { method: string; url: string; body?: unknown }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    const id = decodeURIComponent(url.split("/").at(-2)!)
    const failed = method === "GET" ? id === options.failGet : id === options.failPatch
    const data = method === "GET" ? (id === "b"
      ? { voice: "cove", voices: [voices.breeze, voices.cove] }
      : { voice: "arbor", voices: [voices.arbor, voices.breeze] }) : { ok: true }
    return new Response(JSON.stringify(failed ? { error: { message: "Failed" } } : data), { status: failed ? 500 : 200, headers: { "content-type": "application/json" } })
  }) as typeof fetch
  return calls
}
async function mount(scope: string) {
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  await act(async () => { root!.render(<DashboardApiProvider workspaceId="test"><AccountVoiceCard accounts={accounts} scope={scope} /><Toaster /></DashboardApiProvider>) })
}
async function click(element: Element | null | undefined) {
  if (!element) throw new Error("Expected an element to click")
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })) })
}
function button(text: string) {
  return [...document.querySelectorAll("button")].find(item => item.textContent?.trim() === text)
}
async function choose(name: string) {
  await click(container.querySelector('button[aria-label="Account voice"]'))
  const item = [...document.querySelectorAll('[role="option"]')].find(element => element.textContent?.includes(name))
  await click(item)
}

test.each([["all", 8], ["a /1", 7]] as const)("shows voice placeholders while %s scope loads", async (scope, placeholderCount) => {
  api()
  const underlying = globalThis.fetch
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    await pending
    return underlying(input, init)
  }) as typeof fetch

  await mount(scope)
  const content = container.querySelector('[data-slot="card-content"]')
  expect(container.textContent).toContain("Account voice")
  expect(content?.getAttribute("aria-busy")).toBe("true")
  expect(content?.querySelectorAll('[aria-hidden="true"] [data-slot="skeleton"]')).toHaveLength(placeholderCount)
  expect(content?.querySelector("button, audio")).toBeNull()
  expect(content?.textContent).not.toContain("Loading voices")
  expect(content?.textContent).not.toContain("First")

  await act(async () => { release(); await pending })
  expect(content?.getAttribute("aria-busy")).toBe("false")
  expect(content?.querySelector('[data-slot="skeleton"]')).toBeNull()
  expect(content?.textContent).toContain("First")
  expect(button("Preview")).toBeDefined()
  expect(button(scope === "all" ? "Apply to 2 accounts" : "Apply to account")).toBeDefined()
})

test("empty scope shows the empty state without placeholders", async () => {
  const calls = api()
  await mount("off")
  expect(container.textContent).toContain("No enabled accounts available.")
  expect(container.querySelector('[data-slot="skeleton"]')).toBeNull()
  expect(calls).toHaveLength(0)
})

test("all scope intersects enabled accounts' voices and applies only to those accounts", async () => {
  const calls = api()
  await mount("all")
  expect(calls.map(call => call.url)).toEqual(["/api/admin/oauth-providers/a%20%2F1/voice", "/api/admin/oauth-providers/b/voice"])
  expect(container.textContent).toContain("Mixed")
  await click(container.querySelector('button[aria-label="Account voice"]'))
  const options = [...document.querySelectorAll('[role="option"]')].map(item => item.textContent)
  expect(options.some(text => text?.includes("Breeze"))).toBe(true)
  expect(options.some(text => text?.includes("Arbor") || text?.includes("Cove"))).toBe(false)
  await click([...document.querySelectorAll('[role="option"]')].find(item => item.textContent?.includes("Breeze")))
  expect(button("Preview")?.disabled).toBe(true) // Non-HTTPS previews cannot play.
  await click(button("Apply to 2 accounts"))
  expect(calls.filter(call => call.method === "PATCH")).toEqual([
    { method: "PATCH", url: "/api/admin/oauth-providers/a%20%2F1/voice", body: { voice: "breeze" } },
    { method: "PATCH", url: "/api/admin/oauth-providers/b/voice", body: { voice: "breeze" } },
  ])
  expect(container.querySelector('[data-slot="card"]')?.textContent).not.toContain("Voice updated")
  expect(document.querySelector('[data-sonner-toast]')?.textContent).toContain("Voice updated")
})

test("single scope targets only the selected account and permits HTTPS previews", async () => {
  const calls = api()
  await mount("a /1")
  expect(calls.map(call => call.url)).toEqual(["/api/admin/oauth-providers/a%20%2F1/voice"])
  expect(button("Preview")?.disabled).toBe(false)
  expect(container.querySelector("audio")?.getAttribute("src")).toBe(voices.arbor.previewUrl)
  await choose("Breeze")
  await click(button("Apply to account"))
  expect(calls.filter(call => call.method === "PATCH")).toEqual([{ method: "PATCH", url: "/api/admin/oauth-providers/a%20%2F1/voice", body: { voice: "breeze" } }])
})

test("load failure blocks apply and retry recovers", async () => {
  const calls = api({ failGet: "b" })
  await mount("all")
  expect(container.textContent).toContain("Could not load voice settings for all accounts")
  expect(container.querySelector<HTMLButtonElement>('button[aria-label="Account voice"]')?.disabled).toBe(true)
  expect(button("Apply to 2 accounts")?.disabled).toBe(true)
  api()
  await click(button("Try again"))
  expect(container.textContent).not.toContain("Could not load voice settings")
  expect(calls.some(call => call.method === "PATCH")).toBe(false)
})

test("partial save failure identifies the account and retries only that account", async () => {
  const calls = api({ failPatch: "b" })
  await mount("all")
  await choose("Breeze")
  await click(button("Apply to 2 accounts"))
  expect(container.textContent).toContain("Could not save voice for: Second. Try again.")
  expect(document.querySelector('[data-sonner-toast][data-type="success"]')).toBeNull()
  expect(calls.filter(call => call.method === "GET")).toHaveLength(4)
  expect(button("Retry account")?.disabled).toBe(false)
  await click(button("Retry account"))
  expect(calls.filter(call => call.method === "PATCH").map(call => call.url)).toEqual([
    "/api/admin/oauth-providers/a%20%2F1/voice", "/api/admin/oauth-providers/b/voice", "/api/admin/oauth-providers/b/voice",
  ])
})

test("account changes during a save retain failures and retry only still enabled original targets", async () => {
  const calls = api({ failPatch: "b" })
  const underlying = globalThis.fetch
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PATCH") await pending
    return underlying(input, init)
  }) as typeof fetch
  await mount("all")
  await choose("Breeze")
  await act(async () => { button("Apply to 2 accounts")!.click() })
  const pendingButton = button("Apply to 2 accounts")!
  expect(pendingButton.disabled).toBe(true)
  expect(pendingButton.getAttribute("aria-busy")).toBe("true")
  expect(pendingButton.querySelector(".animate-spin")).not.toBeNull()
  const changed = [{ ...accounts[0], enabled: false }, accounts[1], { id: "new", name: "New", enabled: true }]
  await act(async () => { root!.render(<DashboardApiProvider workspaceId="test"><AccountVoiceCard accounts={changed} scope="all" /></DashboardApiProvider>) })
  await act(async () => { release(); await pending })
  expect(container.textContent).toContain("Could not save voice for: Second. Try again.")
  expect(button("Retry account")?.disabled).toBe(false)
  await click(button("Retry account"))
  expect(calls.filter(call => call.method === "PATCH").map(call => call.url)).toEqual([
    "/api/admin/oauth-providers/a%20%2F1/voice", "/api/admin/oauth-providers/b/voice", "/api/admin/oauth-providers/b/voice",
  ])
})


test("all scope uses the singular action and icon for one enabled account", async () => {
  api()
  await mount("all")
  await act(async () => { root!.render(<DashboardApiProvider workspaceId="test"><AccountVoiceCard accounts={[accounts[0], accounts[2]]} scope="all" /><Toaster /></DashboardApiProvider>) })
  const apply = button("Apply to account")
  expect(apply).toBeDefined()
  expect(apply?.querySelector(".lucide-user-round-check, .lucide-user-check")).not.toBeNull()
  await choose("Breeze")
  await click(apply)
  expect(document.querySelector('[data-sonner-toast]')?.textContent).toContain("Voice updated")
  expect(container.querySelector('[data-slot="card"]')?.textContent).not.toContain("Voice updated")
})
