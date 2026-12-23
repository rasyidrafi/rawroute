import { expect, test } from "./authenticated.fixture"

const path = "/v1/images/generations"

test("studio and API guide share settings and results without exposing gateway keys", async ({ page }) => {
  await page.route("**/api/admin/endpoint-key", route => route.fulfill({ json: { apiKeys: [{ id: "other", name: "Other", key: "unused" }, { id: "studio", name: "Studio", key: "sk-test-studio" }] } }))
  let requests = 0
  await page.route("**/v1/images/generations", route => {
    requests++
    expect(route.request().headers().authorization).toBe("Bearer sk-test-studio")
    expect(route.request().postDataJSON()).toMatchObject({ prompt: "A sailor's view", quality: "high", model: "codex/gpt-image-2" })
    return route.fulfill({ json: { data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }] } })
  })
  await page.goto("/dashboard/ai/overview")
  await page.getByRole("link", { name: "Images", exact: true }).click()
  await expect(page).toHaveURL("/dashboard/ai/images")
  const main = page.getByRole("main")
  await expect(main.getByRole("heading", { name: "Images", exact: true }).last()).toBeVisible()
  const prompt = main.getByRole("textbox", { name: "Prompt" })
  const generate = main.getByRole("button", { name: "Generate", exact: true })
  await expect(generate).toBeDisabled()
  await prompt.fill("A sailor's view")
  await expect(generate).toBeDisabled()
  await main.getByRole("combobox", { name: "Gateway key" }).click()
  await page.getByRole("option", { name: "Studio" }).click()
  await main.getByRole("combobox", { name: "Quality" }).click()
  await page.getByRole("option", { name: "High" }).click()
  await generate.click()
  const image = main.getByRole("img", { name: "Generated result" })
  await expect(image).toBeVisible()
  await main.getByRole("link", { name: "API Guide" }).click()
  await expect(page).toHaveURL("/dashboard/ai/images/api-guide")
  await expect(prompt).toHaveCount(0)
  await expect(page.locator('a[href="/dashboard/ai/images"][aria-current="page"]').first()).toBeVisible()
  const code = main.locator("pre")
  await expect(code).toContainText('"quality": "high"')
  await expect(code).not.toContainText("sk-test-studio")
  await main.getByRole("tab", { name: "Python" }).click()
  await expect(code).toContainText("A sailor's view")
  await main.getByRole("tab", { name: "JavaScript" }).click()
  await expect(code).toContainText("process.env.RAWROUTE_API_KEY")
  await page.goBack()
  await expect(prompt).toHaveValue("A sailor's view")
  await expect(image).toBeVisible()
  await page.goForward()
  await main.getByRole("link", { name: "Images", exact: true }).click()
  await expect(image).toBeVisible()
  expect(requests).toBe(1)
  await page.setViewportSize({ width: 390, height: 844 })
  await main.getByRole("link", { name: "API Guide" }).click()
  await page.reload()
  await expect(code).toContainText("/v1/images/generations")
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test("image API uses the signed-in Codex account in the gateway key's workspace", async ({ page }) => {
  const name = "Images E2E workspace"
  const created = await page.request.post("/api/admin/workspaces", { data: { name } })
  expect(created.ok()).toBe(true)
  const { workspace } = await created.json()
  const scope = { "x-rawroute-workspace-id": workspace.id }
  try {
    const key = await page.request.post("/api/admin/api-keys", { headers: scope, data: { name: "Images E2E", key: "sk-e2e-images" } })
    expect(key.ok()).toBe(true)
    const headers = { authorization: "Bearer sk-e2e-images" }
    const data = { model: "codex/gpt-image-2", prompt: "A blue circle", size: "1024x1024" }
    expect((await page.request.post(path, { data })).status()).toBe(401)
    expect((await page.request.post(path, { headers, data })).status()).toBe(503)

    const start = await page.request.post("/api/admin/oauth-providers/codex/device/start", { headers: scope })
    expect(start.ok()).toBe(true)
    const { loginId, authorizationUrl } = await start.json()
    const state = new URL(authorizationUrl).searchParams.get("state")
    const callback = await page.request.post("/api/admin/oauth-providers/codex/device/callback", {
      headers: scope, data: { loginId, redirectUrl: `http://localhost:1455/auth/callback?code=e2e-code&state=${state}` },
    })
    expect(callback.ok()).toBe(true)

    const catalog = await page.request.get("/v1/models", { headers })
    expect((await catalog.json()).data).toContainEqual(expect.objectContaining({ id: data.model, protocol: "openai-images" }))
    const result = await page.request.post(path, { headers, data })
    expect(result.status()).toBe(200)
    const image = await result.json()
    expect(image).toMatchObject({ created: 1780000000, size: "1024x1024", data: [{ b64_json: expect.any(String) }] })
    expect(Buffer.from(image.data[0].b64_json, "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a")

    const stream = await page.request.post(`/openai${path}`, { headers, data: { ...data, stream: true } })
    expect(stream.status()).toBe(200)
    expect(stream.headers()["content-type"]).toContain("text/event-stream")
    expect(await stream.text()).toContain('"type":"image_generation.completed"')
  } finally {
    const deleted = await page.request.delete(`/api/admin/workspaces/${workspace.id}`, { data: { confirmation: name } })
    expect(deleted.ok()).toBe(true)
  }
})
