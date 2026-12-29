import { expect, test } from "./authenticated.fixture"
import type { LinkedServerStatus } from "../../packages/gateway-ai/src/contracts/linked-servers"

const path = "/dashboard/ai/linked-servers"
const fingerprintA = "ab".repeat(32)
const fingerprintB = "cd".repeat(32)

function pairingLink() {
  const fragment = Buffer.from(JSON.stringify({ token: "invite-secret", nodeId: "server-a", fingerprint: fingerprintA })).toString("base64url")
  return `https://a.example/pair#${fragment}`
}

function unlinkedStatus(): LinkedServerStatus {
  return { nodeId: "local-node", fingerprint: fingerprintB, link: null }
}

test("Linked Servers uses its route loading fallback and keeps invitation fragments out of browser history and telemetry", async ({ page }) => {
  const invitation = pairingLink()
  const events: unknown[] = []
  let releaseWorkspaces!: () => void
  const workspacesReady = new Promise<void>(resolve => { releaseWorkspaces = resolve })

  await page.route("**/api/admin/workspaces", async route => {
    await workspacesReady
    await route.fulfill({ json: { workspaces: [{ id: "default", name: "Default", status: "active", isDefault: true }] } })
  })
  await page.route("**/api/linked-servers/status", route => route.fulfill({ json: unlinkedStatus() }))
  await page.route("**/api/linked-servers/invite", route => route.fulfill({ json: { url: invitation, expiresAt: "2026-12-29T12:10:00.000Z" } }))
  await page.route("**/api/admin/logs/events", async route => {
    events.push(route.request().postDataJSON())
    await route.fulfill({ json: { ok: true } })
  })

  await page.goto(path)
  try {
    await expect(page.locator('[data-variant="linked-servers"]')).toBeVisible()
  } finally {
    releaseWorkspaces()
  }

  await expect(page.getByRole("heading", { level: 2, name: "Linked Servers" })).toBeVisible()
  await expect(page.getByRole("link", { name: "Linked Servers", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Create pairing link", exact: true }).click()
  await expect(page.locator("#linked-server-invitation")).toHaveValue(invitation)
  expect(page.url()).toBe(`http://127.0.0.1:3100${path}`)
  await expect.poll(() => events.length).toBeGreaterThan(0)
  expect(JSON.stringify(events)).not.toContain(invitation)
  expect(JSON.stringify(events)).not.toContain("invite-secret")
})

test("admins review a server identity before linking and confirm unlinking", async ({ page }) => {
  let status = unlinkedStatus()
  let joinedUrl: string | undefined
  let unlinked = false
  const events: unknown[] = []

  await page.route("**/api/linked-servers/status", route => route.fulfill({ json: status }))
  await page.route("**/api/linked-servers/join", async route => {
    joinedUrl = (route.request().postDataJSON() as { url: string }).url
    status = {
      nodeId: "local-node",
      fingerprint: fingerprintB,
      link: {
        role: "B",
        peerId: "server-a",
        peerFingerprint: fingerprintA,
        origin: "https://a.example",
        syncFrom: "2026-12-01T00:00:00.000Z",
        status: "active",
        lastPush: "2026-12-29T00:00:00.000Z",
        lastPull: "2026-12-29T00:01:00.000Z",
        nextRun: "2026-12-30T19:00:00.000Z",
        pending: 3,
        conflicts: 1,
        error: null,
        running: false,
      },
    }
    await route.fulfill({ json: { ok: true } })
  })
  await page.route("**/api/linked-servers/unlink", async route => {
    unlinked = true
    status = unlinkedStatus()
    await route.fulfill({ json: { ok: true } })
  })
  await page.route("**/api/admin/logs/events", async route => {
    events.push(route.request().postDataJSON())
    await route.fulfill({ json: { ok: true } })
  })

  await page.goto(path)
  const link = pairingLink()
  await page.getByLabel("Pairing link", { exact: true }).fill(link)
  await page.getByRole("button", { name: "Review link", exact: true }).click()
  const review = page.getByRole("dialog")
  await expect(review.getByRole("heading", { name: "Confirm server identity" })).toBeVisible()
  await expect(review.getByText("https://a.example", { exact: true })).toBeVisible()
  await expect(review.getByText(fingerprintA, { exact: true })).toBeVisible()
  await review.getByRole("button", { name: "Link server", exact: true }).click()
  await expect(page.getByText("Usage shared since", { exact: true })).toBeVisible()
  expect(joinedUrl).toBe(link)
  expect(page.url()).toBe(`http://127.0.0.1:3100${path}`)
  await expect(page.getByText("3", { exact: true })).toBeVisible()
  await expect(page.getByText("1", { exact: true })).toBeVisible()

  await page.getByRole("button", { name: "Unlink", exact: true }).click()
  const confirmation = page.getByRole("dialog")
  await expect(confirmation.getByText("Usage already received remains in this workspace’s totals.")).toBeVisible()
  await confirmation.getByRole("button", { name: "Unlink server", exact: true }).click()
  await expect(page.getByRole("button", { name: "Create pairing link", exact: true })).toBeVisible()
  expect(unlinked).toBe(true)
  expect(JSON.stringify(events)).not.toContain(link)
  expect(JSON.stringify(events)).not.toContain("invite-secret")
})
