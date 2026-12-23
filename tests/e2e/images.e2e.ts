import { expect, test } from "./authenticated.fixture"

const path = "/v1/images/generations"

test("Gateway Images opens and reloads as an empty page", async ({ page }) => {
  await page.goto("/dashboard/ai/overview")
  await page.getByRole("link", { name: "Images", exact: true }).click()
  await expect(page).toHaveURL("/dashboard/ai/images")
  const main = page.getByRole("main")
  await expect(main.getByRole("heading", { name: "Images", exact: true }).last()).toBeVisible()
  await expect(main.getByRole("textbox")).toHaveCount(0)
  await page.reload()
  await expect(main.getByRole("heading", { name: "Images", exact: true }).last()).toBeVisible()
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
