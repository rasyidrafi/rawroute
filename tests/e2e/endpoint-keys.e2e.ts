import { randomUUID } from "node:crypto"
import { expect, test, type Page } from "@playwright/test"

async function authenticate(page: Page) {
  let response = await page.request.post("/api/auth/login", { data: { password: "123456" } })
  if (!response.ok()) response = await page.request.post("/api/auth/login", { data: { password: "private-password" } })
  expect(response.ok()).toBe(true)
  if ((await (await page.request.get("/api/admin/account")).json()).mustChangePassword) {
    expect((await page.request.post("/api/admin/account/password", { data: { password: "private-password" } })).ok()).toBe(true)
  }
}

test("Dangerously Open Mode registers a first hit and keeps the key after deactivation", async ({ page }) => {
  await authenticate(page)
  const headers = { "x-rawroute-workspace-id": "default" }
  const token = `sk-open-${randomUUID()}`
  const request = (value: string) => page.request.get("/v1/models", { headers: { authorization: `Bearer ${value}` } })
  const keys = async () => (await (await page.request.get("/api/admin/endpoint-key", { headers })).json() as { apiKeys: { id: string; key: string }[] }).apiKeys
  const existing = new Set((await keys()).map(key => key.id))
  await page.goto("/dashboard/ai/endpoint")
  await page.getByRole("button", { name: "Activate", exact: true }).click()
  try {
    await page.getByRole("button", { name: "Activate Dangerously Open Mode" }).click()
    const deactivate = page.getByRole("button", { name: "Deactivate", exact: true })
    await expect(deactivate).toBeVisible()
    expect((await page.request.get("/v1/models")).status()).toBe(401)
    expect((await request(token)).ok()).toBe(true)
    const badge = page.getByText("Open Mode", { exact: true })
    await expect(badge).toBeVisible({ timeout: 10000 })
    const preview = page.getByText(`sk-open${"•".repeat(20)}${token.slice(-4)}`, { exact: true })
    await expect(preview).toBeVisible()
    await deactivate.click()
    await expect(badge).toHaveCount(0)
    await expect(preview).toBeVisible()
    expect((await request(token)).ok()).toBe(true)
    expect((await request(`${token}-new`)).status()).toBe(401)
  } finally {
    await page.request.patch("/api/admin/endpoint-key", { headers, data: { openMode: false } })
    for (const key of await keys()) if (!key.key && !existing.has(key.id)) await page.request.delete(`/api/admin/api-keys/${key.id}`, { headers })
  }
})

test("gateway API keys can be rotated to a custom token without changing identity", async ({ page }) => {
  await authenticate(page)
  const keyName = `Rotation test ${randomUUID()}`
  const originalToken = `sk-e2e-rotation-old-${randomUUID()}`
  const replacementToken = `sk-e2e-rotation-new-${randomUUID()}`
  const endpointKeys = async () => {
    const response = await page.request.get("/api/admin/endpoint-key", { headers: { "x-rawroute-workspace-id": "default" } })
    return response.ok() ? (await response.json() as { apiKeys: Array<{ id: string; name: string; key: string }> }).apiKeys : []
  }

  try {
    await page.goto("/dashboard/ai/endpoint")
    await page.getByRole("button", { name: "Create key", exact: true }).click()
    const createDialog = page.getByRole("dialog")
    await expect(createDialog.getByRole("button", { name: "Create key", exact: true }).locator("svg.lucide-save")).toBeVisible()
    await createDialog.getByLabel("Key Name").fill(keyName)
    await createDialog.getByLabel("Key Value").fill(originalToken)
    await createDialog.getByRole("button", { name: "Create key", exact: true }).click()
    await expect(page.getByRole("heading", { name: "API key created" })).toBeVisible()
    await expect(page.getByText(originalToken, { exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Done", exact: true }).click()

    const original = (await endpointKeys()).find(apiKey => apiKey.name === keyName)
    expect(original).toBeDefined()

    const actions = page.getByRole("button", { name: `Copy ${keyName}` }).locator("..")
    await expect(actions.getByRole("button")).toHaveCount(3)
    await expect(actions).toHaveCSS("gap", "4px")

    const edit = page.getByRole("button", { name: `Edit ${keyName}`, exact: true })
    const dialog = page.getByRole("dialog", { name: "Edit API key" })
    const save = dialog.getByRole("button", { name: "Save changes" })
    const value = dialog.getByLabel("New Key Value")
    const generate = dialog.getByRole("button", { name: "Generate" })
    await edit.click()
    await expect(value).toHaveValue("")
    await generate.click()
    await expect(value).toHaveValue(/^sk-rr-[a-f0-9]{64}$/)
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await edit.click()
    await expect(value).toHaveValue("")
    const renamed = `${keyName} renamed`
    await dialog.getByLabel("Key Name").fill(renamed)
    await save.click()
    const renamedEdit = page.getByRole("button", { name: `Edit ${renamed}` })
    await expect(renamedEdit).toBeVisible()
    expect((await endpointKeys()).find(k => k.id === original!.id)).toMatchObject({ name: renamed, key: originalToken })

    await renamedEdit.click()
    await dialog.getByLabel("Key Name").fill(keyName)
    await value.fill(replacementToken)
    await expect(dialog.getByText(/immediately disable/)).toBeVisible()
    await save.click()
    await expect(page.getByRole("heading", { name: "API key replaced" })).toBeVisible()
    await expect(page.getByText(replacementToken, { exact: true })).toBeVisible()
    await expect(page.getByText(/previous token no longer works for new requests/)).toBeVisible()
    await page.getByRole("button", { name: "Done", exact: true }).click()

    const rotated = (await endpointKeys()).find(apiKey => apiKey.name === keyName)
    expect(rotated).toMatchObject({ id: original!.id, name: keyName, key: replacementToken })

    const request = (token: string) => page.request.post("/v1/chat/completions", {
      headers: { authorization: `Bearer ${token}` },
      data: { model: "missing-test-model", messages: [{ role: "user", content: "test" }] },
    })
    expect((await request(originalToken)).status()).toBe(401)
    expect((await request(replacementToken)).status()).not.toBe(401)

    await edit.click()
    await generate.click()
    const generated = await value.inputValue()
    await save.click()
    await expect(page.getByText(generated, { exact: true })).toBeVisible()
    expect((await request(replacementToken)).status()).toBe(401)
    expect((await request(generated)).status()).not.toBe(401)
  } finally {
    const created = (await endpointKeys()).find(apiKey => apiKey.name.startsWith(keyName))
    if (created) await page.request.delete(`/api/admin/api-keys/${created.id}`, { headers: { "x-rawroute-workspace-id": "default" } })
  }
})
