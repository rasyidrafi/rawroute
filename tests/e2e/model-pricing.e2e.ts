import { expect, test } from "@playwright/test"

test("provider model pricing preserves edited context rates and repricing stays available", async ({ page }) => {
  let login = await page.request.post("/api/auth/login", { data: { password: "123456" } })
  if (!login.ok()) login = await page.request.post("/api/auth/login", { data: { password: "private-password" } })
  expect(login.ok()).toBe(true)
  if ((await (await page.request.get("/api/admin/account")).json()).mustChangePassword) expect((await page.request.post("/api/admin/account/password", { data: { password: "private-password" } })).ok()).toBe(true)
  const headers = { "x-rawroute-workspace-id": "default" }
  const response = await page.request.post("/api/admin/providers", { headers, data: { provider: { name: "Pricing editor test", prefix: "pricingtest", baseUrl: "https://example.com/v1", protocol: "openai-chat", authType: "none" } } })
  expect(response.ok()).toBe(true)
  const { providerId } = await response.json()
  const rates = { inputMicrosPerMillion: 2500000, outputMicrosPerMillion: 8000000, cacheReadMicrosPerMillion: 250000, cacheCreationMicrosPerMillion: 3000000 }
  const tier = { id: "long", thresholdTokens: 32000, ...rates, inputMicrosPerMillion: 5000000 }
  const add = async (name: string, id: string, priced: boolean) => {
    const result = await page.request.post("/api/admin/model-editor", { headers, data: { providerId, identity: { name, gatewayModelId: id, upstreamModel: id }, patch: priced ? { pricing: { rates, contextTiers: [tier], serviceTiers: [] } } : {} } })
    expect(result.ok(), await result.text()).toBe(true)
    return (await result.json()).model
  }
  const first = await add("Price first", "first", true)
  await add("Price second", "second", false)
  await page.goto(`/dashboard/ai/providers/${providerId}`)
  await expect(page.getByRole("row").filter({ hasText: "Price first" })).toContainText("$2.50 / $8")
  await expect(page.getByRole("row").filter({ hasText: "Price second" })).toContainText("Not priced")
  await page.getByRole("button", { name: "Configure Price first" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("tab", { name: "Pricing" }).click()
  await dialog.getByRole("tab",{name:"Context",exact:true}).click()
  await expect(dialog.getByLabel("Context 32000 Input")).toHaveValue("5")
  await dialog.getByRole("tab",{name:"Standard",exact:true}).click()
  await dialog.getByLabel("Standard Input").fill("99")
  await dialog.getByRole("button", { name: "Cancel" }).click()
  await page.getByRole("button", { name: "Configure Price first" }).click()
  await dialog.getByRole("tab", { name: "Pricing" }).click()
  await expect(dialog.getByLabel("Standard Input")).toHaveValue("2.5")
  await dialog.getByLabel("Standard Input").fill("2.75")
  await dialog.getByRole("tab",{name:"Context",exact:true}).click()
  await dialog.getByLabel("Context 32000 Output").fill("9")
  await dialog.getByRole("button", { name: "Save", exact: true }).click()
  const detail = await (await page.request.get(`/api/admin/model-editor?${new URLSearchParams({ providerId, modelId: first.id })}`, { headers })).json()
  expect(detail.currentVersion).toMatchObject({ inputMicrosPerMillion: 2750000, contextTiers: [expect.objectContaining({ outputMicrosPerMillion: 9000000 })] })
  await expect(page.getByRole("row").filter({ hasText: "Price first" })).toContainText("$2.75 / $9")
  await page.getByRole("button", { name: "Configure Price first" }).click()
  await dialog.getByRole("tab", { name: "Pricing" }).click()
  await expect(dialog.getByRole('button',{name:'Reprice…'})).toBeEnabled()
})
