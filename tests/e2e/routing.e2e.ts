import { expect, test, type Page } from "@playwright/test"

async function authenticate(page: Page) {
  let login = await page.request.post("/api/auth/login", {
    data: { password: "123456" },
  })
  if (!login.ok()) {
    login = await page.request.post("/api/auth/login", {
      data: { password: "private-password" },
    })
  }
  expect(login.ok()).toBe(true)

  const account = await page.request.get("/api/admin/account")
  expect(account.ok()).toBe(true)
  if ((await account.json()).mustChangePassword) {
    const password = await page.request.post("/api/admin/account/password", {
      data: { password: "private-password" },
    })
    expect(password.ok()).toBe(true)
  }
}

test("shared model rows shorten only the workspace ID and copy the full model ID", async ({ page, context }) => {
  await authenticate(page)
  const id = "aaeeb93b-6718-40b9-8679-f5b37b73bb55"
  const model = "codex/gpt-5.6-luna"
  await page.route("**/api/admin/combos", route => route.fulfill({ json: { combos: [], models: [], sharedModels: [{ id: "shared", ownerWorkspaceId: id, ownerWorkspaceName: id, sourceGatewayModelId: model, qualifiedModelId: `${id}/${model}`, status: "revoked" }] } }))
  await page.goto("/dashboard/ai/routing")
  await expect(page.getByText(model, { exact: true })).toBeVisible()
  const workspace = page.getByRole("button", { name: id, exact: true })
  await expect(workspace).toHaveText("aaeeb93b…bb55")
  await workspace.hover()
  const tooltip = page.locator('[data-slot="tooltip-content"]')
  await expect(tooltip).toBeVisible()
  await expect(tooltip).toHaveText(id)
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.getByRole("button", { name: `Copy full model ID for ${model}` }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${id}/${model}`)
})

test("combos flag a missing provider model even beyond the fallback preview", async ({ page }) => {
  await authenticate(page)
  const ids = ["p/one", "p/two", "p/three", "p/four", "p/deleted"]
  await page.route("**/api/admin/combos", route => route.fulfill({ json: {
    combos: [{ id: "route", combo: "route", name: "Test route", members: ids.map(modelId => ({ modelId, reasoning: { mode: "override", effort: "high" }, validation: { status: "verified" } })) }],
    models: ids.slice(0, 4).map(gatewayModelId => ({ gatewayModelId })), sharedModels: [],
  } }))
  await page.goto("/dashboard/ai/routing")
  const member = page.getByRole("listitem").filter({ hasText: "p/deleted" })
  await expect(member.getByText("Unavailable", { exact: true })).toBeVisible()
  await expect(page.getByRole("table", { name: "Combos", exact: true }).getByText("verified", { exact: true })).toHaveCount(0)
  await expect(page.getByText("+1 more", { exact: true })).toBeVisible()
})

async function seedProviderAndModel(page: Page) {
  const providers = await page.request.get("/api/admin/providers", { headers: { "x-rawroute-workspace-id": "default" } })
  expect(providers.ok()).toBe(true)
  const existing = ((await providers.json()).providers as Array<{ id: string; prefix: string }>).find((provider) => provider.prefix === "alias-target")
  const providerResponse = await page.request.post("/api/admin/providers", { headers: { "x-rawroute-workspace-id": "default" },
    data: {
      provider: {
        ...(existing ? { originalId: existing.id } : {}),
        name: "Alias Target",
        prefix: "alias-target",
        baseUrl: "https://example.com/v1",
        protocol: "openai-chat",
        authType: "none",
        headers: {},
      },
    },
  })
  expect(providerResponse.ok()).toBe(true)
  const providerId = (await providerResponse.json()).providerId as string

  const detail = await page.request.get(`/api/admin/providers/${providerId}`, { headers: { "x-rawroute-workspace-id": "default" } })
  expect(detail.ok()).toBe(true)
  const existingModels = new Set(((await detail.json()).models as Array<{ gatewayModelId: string }>).map((model) => model.gatewayModelId))
  for (const model of [
    { gatewayModelId: "target-model", name: "Target Model", upstreamModel: "upstream/target-model" },
    { gatewayModelId: "target-model-2", name: "Target Model Two", upstreamModel: "upstream/target-model-2" },
  ]) {
    if (existingModels.has(`alias-target/${model.gatewayModelId}`)) continue
    const modelResponse = await page.request.post(`/api/admin/providers/${providerId}/models`, { headers: { "x-rawroute-workspace-id": "default" },  data: { model } })
    expect(modelResponse.ok()).toBe(true)
  }
}

test("Model routing creates, deduplicates and deletes a single-model combo", async ({ page }) => {
  await authenticate(page)
  await seedProviderAndModel(page)
  await page.goto("/dashboard/ai/routing")
  await expect(page.getByRole("link", { name: "Model & Combos" })).toBeVisible()
  await expect(page.getByText("No combos yet.", { exact: false })).toBeVisible()

  await page.getByRole("button", { name: "Add combo" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByPlaceholder("auto", { exact: true }).fill("my-cool-model")
  await dialog.getByPlaceholder("Automatic fallback", { exact: true }).fill("My Cool Model")
  await dialog.getByRole("combobox").filter({ hasText: "Select a local or shared model" }).click()
  await page.getByRole("option", { name: /^alias-target\/target-model\s/ }).click()
  await dialog.getByRole("button", { name: "Add model" }).click()
  await dialog.getByRole("button", { name: "Add combo" }).click()
  await expect(dialog).toBeHidden()
  const comboTable = page.getByRole("table", { name: "Combos", exact: true })
  await expect(comboTable.getByRole("columnheader")).toHaveText(["Model", "Gateway ID", "Models / fallback order", "Actions"])
  for (const [table, detail] of [["Combos", "Models / fallback order"], ["Models", "Input / Output"]]) {
    const headers = page.getByRole("table", { name: table, exact: true })
    const width = (name: string) => headers.getByRole("columnheader", { name }).evaluate(el => el.getBoundingClientRect().width)
    expect(await width(detail)).toBeGreaterThan(await width("Gateway ID"))
  }
  const cells = comboTable.getByRole("row").nth(1).getByRole("cell")
  await expect(cells.nth(0)).toHaveText("My Cool Model")
  await expect(cells.nth(1).getByRole("button", { name: "Copy gateway ID my-cool-model" })).toBeVisible()
  await expect(page.getByRole("table").filter({ hasText: "Models / fallback order" }).getByRole("cell", { name: "alias-target/target-model", exact: true })).toBeVisible()

  await page.getByRole("main").getByRole("button", { name: "Add combo" }).click()
  await dialog.getByPlaceholder("auto", { exact: true }).fill("my-cool-model")
  await dialog.getByPlaceholder("Automatic fallback", { exact: true }).fill("Duplicate")
  await dialog.getByRole("combobox").filter({ hasText: "Select a local or shared model" }).click()
  await page.getByRole("option", { name: /^alias-target\/target-model\s/ }).click()
  await dialog.getByRole("button", { name: "Add model" }).click()
  await dialog.getByRole("button", { name: "Add combo" }).click()
  await expect(page.getByText("Combo gateway ID is already in use.")).toBeVisible()
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click()
  await expect(page.getByRole("table").filter({ hasText: "Models / fallback order" }).getByRole("row")).toHaveCount(2)

  await page.getByRole("button", { name: "Edit My Cool Model" }).click()
  await dialog.getByPlaceholder("Automatic fallback", { exact: true }).fill("My Cool Model Edited")
  await page.getByRole("dialog").getByRole("button", { name: "Save changes" }).click()
  await expect(page.getByText("My Cool Model Edited")).toBeVisible()
  await expect(page.getByText("my-cool-model")).toBeVisible()

  await page.getByRole("button", { name: "Delete My Cool Model Edited?" }).click()
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click()
  await expect(page.getByText("No combos yet.", { exact: false })).toBeVisible()

})

test("Model routing menu creates, reorders and deletes a fallback combo", async ({ page }) => {
  await authenticate(page)
  await seedProviderAndModel(page)
  await page.goto("/dashboard/ai/routing")
  await expect(page.getByText("No combos yet.", { exact: false })).toBeVisible()

  await page.getByRole("main").getByRole("button", { name: "Add combo" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByPlaceholder("auto", { exact: true }).fill("coding-fallback")
  await dialog.getByPlaceholder("Automatic fallback", { exact: true }).fill("Coding fallback")
  await dialog.getByRole("combobox").filter({ hasText: "Select a local or shared model" }).click()
  await page.getByRole("option", { name: /^alias-target\/target-model\s/ }).click()
  await dialog.getByRole("button", { name: "Add model" }).click()
  await dialog.getByRole("combobox").filter({ hasText: "Select a local or shared model" }).click()
  await page.getByRole("option", { name: /alias-target\/target-model-2/ }).click()
  await dialog.getByRole("button", { name: "Add model" }).click()
  await dialog.getByRole("button", { name: "Add combo" }).click()
  await expect(dialog).toBeHidden()

  await expect(page.getByText("coding-fallback")).toBeVisible()
  await expect(page.getByRole("table").filter({ hasText: "Models / fallback order" }).getByText("alias-target/target-model-2")).toBeVisible()

  await page.getByRole("button", { name: "Edit Coding fallback" }).click()
  const dragHandle = dialog.getByRole("button", { name: "Drag alias-target/target-model-2 to reorder" })
  const targetHandle = dialog.getByRole("button", { name: "Drag alias-target/target-model to reorder", exact: true })
  const target = await targetHandle.boundingBox()
  expect(target).not.toBeNull()
  await dragHandle.hover()
  await page.mouse.down()
  await page.mouse.move(target!.x + target!.width / 2, target!.y + target!.height / 2, { steps: 12 })
  await page.mouse.up()
  await dialog.getByRole("button", { name: "Save changes" }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole("row").filter({ hasText: "Coding fallback" }).locator("ol li")).toHaveText(["alias-target/target-model-2", "alias-target/target-model"])

  await page.getByRole("button", { name: "Delete Coding fallback?" }).click()
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click()
  await expect(page.getByText("No combos yet.", { exact: false })).toBeVisible()

})

test("Model routing keeps open and closed fallback cards stable when reordered in either direction", async ({ page }) => {
  await authenticate(page)
  await seedProviderAndModel(page)
  await page.goto("/dashboard/ai/routing")
  await page.getByRole("main").getByRole("button", { name: "Add combo" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByPlaceholder("auto", { exact: true }).fill("open-closed-reorder")
  await dialog.getByPlaceholder("Automatic fallback", { exact: true }).fill("Open closed reorder")
  await dialog.getByRole("combobox").filter({ hasText: "Select a local or shared model" }).click()
  await page.getByRole("option", { name: /^alias-target\/target-model\s/ }).click()
  await dialog.getByRole("button", { name: "Add model" }).click()
  await dialog.getByRole("combobox").filter({ hasText: "Select a local or shared model" }).click()
  await page.getByRole("option", { name: /alias-target\/target-model-2/ }).click()
  await dialog.getByRole("button", { name: "Add model" }).click()
  await dialog.getByRole("button", { name: "Add combo" }).click()
  await expect(dialog).toBeHidden()

  await page.getByRole("button", { name: "Edit Open closed reorder" }).click()
  const cards = dialog.locator(".sortable-member")
  await dialog.getByRole("button", { name: "Configure alias-target/target-model", exact: true }).click()

  async function drag(sourceId: string, targetId: string) {
    const sourceHandle = dialog.getByRole("button", { name: `Drag ${sourceId} to reorder`, exact: true })
    const currentOrder = await cards.evaluateAll(elements => elements.map(element => element.querySelector<HTMLButtonElement>('button[aria-label^="Drag "]')?.getAttribute("aria-label")?.replace(/^Drag | to reorder$/g, "")))
    const targetIndex = currentOrder.indexOf(targetId)
    const [sourceHandleBox, sourceCardBox, targetBox] = await Promise.all([
      sourceHandle.boundingBox(),
      sourceHandle.evaluate(element => element.closest<HTMLElement>(".sortable-member")!.getBoundingClientRect().toJSON()),
      cards.nth(targetIndex).boundingBox(),
    ])
    expect(targetIndex).toBeGreaterThanOrEqual(0)
    expect(sourceHandleBox).not.toBeNull()
    expect(targetBox).not.toBeNull()
    await page.mouse.move(sourceHandleBox!.x + sourceHandleBox!.width / 2, sourceHandleBox!.y + sourceHandleBox!.height / 2)
    await page.mouse.down()
    const activeCenterOffset = sourceCardBox.height / 2 - (sourceHandleBox!.y + sourceHandleBox!.height / 2 - sourceCardBox.top)
    const targetPointerY = targetBox!.y + targetBox!.height / 2 - activeCenterOffset
    await page.mouse.move(targetBox!.x + targetBox!.width / 2, targetPointerY, { steps: 16 })
    const dragged = cards.nth(currentOrder.indexOf(sourceId))
    await expect(dragged).toHaveClass(/z-20/)
    // Inspect the live drag, not just the settled DOM after pointer release.
    for (const card of await cards.all()) {
      await expect.poll(() => card.evaluate(element => Math.abs(element.getBoundingClientRect().height - (element as HTMLElement).offsetHeight))).toBeLessThan(1)
    }
    await dialog.screenshot({ path: test.info().outputPath(`drag-${sourceId.endsWith("-2") ? "collapsed" : "expanded"}.png`) })
    await page.mouse.up()
    const expectedOrder = [...currentOrder]
    const sourceIndex = expectedOrder.indexOf(sourceId)
    expectedOrder.splice(sourceIndex, 1)
    expectedOrder.splice(targetIndex, 0, sourceId)
    await expect.poll(async () => cards.evaluateAll(elements => elements.map(element => element.querySelector<HTMLButtonElement>('button[aria-label^="Drag "]')?.getAttribute("aria-label")))).toEqual(expectedOrder.map(id => `Drag ${id} to reorder`))
    const boxes = await cards.evaluateAll(elements => elements.map(element => {
      const { top, bottom, height } = element.getBoundingClientRect()
      return { top, bottom, height }
    }))
    expect(boxes).toHaveLength(2)
    await expect.poll(async () => cards.evaluateAll(elements => {
      const boxes = elements.map(element => element.getBoundingClientRect())
      return boxes.length === 2 && boxes[1]!.top >= boxes[0]!.bottom - 1 && boxes.every(box => box.height > 40)
    })).toBe(true)
  }

  await expect(cards.nth(0).getByRole("button", { name: "Collapse alias-target/target-model" })).toBeVisible()
  await expect(cards.nth(1).getByRole("button", { name: "Configure alias-target/target-model-2" })).toBeVisible()
  await drag("alias-target/target-model-2", "alias-target/target-model")
  await expect(cards.nth(0)).toContainText("alias-target/target-model-2")
  await expect(cards.nth(1)).toContainText("alias-target/target-model")
  await expect(cards.nth(1).getByRole("button", { name: "Collapse alias-target/target-model" })).toBeVisible()
  await expect.poll(async () => (await cards.nth(0).boundingBox())?.height).toBeLessThan(80)
  await expect.poll(async () => (await cards.nth(1).boundingBox())?.height).toBeGreaterThan(100)
  await drag("alias-target/target-model", "alias-target/target-model-2")
  await expect(cards.nth(0)).toContainText("alias-target/target-model")
  await expect(cards.nth(1)).toContainText("alias-target/target-model-2")
  await expect(cards.nth(0).getByRole("button", { name: "Collapse alias-target/target-model" })).toBeVisible()
  await expect.poll(async () => (await cards.nth(0).boundingBox())?.height).toBeGreaterThan(100)
  await expect.poll(async () => (await cards.nth(1).boundingBox())?.height).toBeLessThan(80)

  await dialog.getByRole("button", { name: "Close" }).click()
  await page.getByRole("button", { name: "Delete Open closed reorder?" }).click()
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click()
})

test("Model routing applies OpenAI Fast to a combo member", async ({ page }) => {
  await authenticate(page)
  await seedProviderAndModel(page)
  const headers={"x-rawroute-workspace-id":"default"}
  const {models}=await (await page.request.get("/api/admin/model-editor",{headers})).json()
  const model=models.find((m:{gatewayModelId:string})=>m.gatewayModelId==="alias-target/target-model")
  const longTier="custom-extended-service-tier-for-narrow-policy-fields"
  const rates={inputMicrosPerMillion:1,outputMicrosPerMillion:1,cacheReadMicrosPerMillion:0,cacheCreationMicrosPerMillion:0}
  expect((await page.request.post("/api/admin/model-editor",{headers,data:{modelId:model.id,providerId:model.providerId,identity:{},patch:{requestDefaults:{serviceTier:longTier,reasoning:{mode:"override",effort:"high"}},pricing:{rates,contextTiers:[],serviceTiers:[{serviceTier:"priority",multiplier:2,contextTiers:[]},{serviceTier:longTier,multiplier:1,contextTiers:[]}]}}}})).ok()).toBe(true)
  page.on("dialog", dialog => dialog.accept())
  await page.goto("/dashboard/ai/routing")
  await page.getByRole("main").getByRole("button", { name: "Add combo" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByPlaceholder("auto", { exact: true }).fill("fast-member-combo")
  await dialog.getByPlaceholder("Automatic fallback", { exact: true }).fill("Fast member combo")
  await dialog.getByRole("combobox").filter({ hasText: "Select a local or shared model" }).click()
  await page.getByRole("option", { name: /^alias-target\/target-model\s/ }).click()
  await dialog.getByRole("button", { name: "Add model" }).click()
  const tierTrigger=dialog.getByRole("combobox",{name:"Service tier"})
  await expect(tierTrigger).toHaveAttribute("title", `Provider default (${longTier})`)
  expect(await tierTrigger.locator('[data-slot="select-value"] span').evaluate(el=>el.scrollWidth>el.clientWidth && getComputedStyle(el).textOverflow==="ellipsis")).toBe(true)
  expect(await tierTrigger.evaluate(el=>el.getBoundingClientRect().right <= el.closest('.sortable-member')!.getBoundingClientRect().right)).toBe(true)
  await dialog.getByRole("combobox", { name: "Service tier" }).click()
  await page.getByRole("option", { name: "priority" }).click()
  await expect(dialog.getByRole("combobox",{name:"Effort"})).toContainText("Provider default (high)")

  await dialog.getByRole("button", { name: "Add combo" }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole("row").filter({ hasText: "Fast member combo" }).getByText("priority")).toBeVisible()
})

test("Model routing effort autocomplete accepts custom values and suggests presets", async ({ page }) => {
  await authenticate(page)
  await seedProviderAndModel(page)
  await page.goto("/dashboard/ai/routing")
  await page.getByRole("main").getByRole("button", { name: "Add combo" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByPlaceholder("auto", { exact: true }).fill("effort-autocomplete")
  await dialog.getByPlaceholder("Automatic fallback", { exact: true }).fill("Effort autocomplete")
  await dialog.getByRole("combobox").filter({ hasText: "Select a local or shared model" }).click()
  await page.getByRole("option", { name: /^alias-target\/target-model\s/ }).click()
  await dialog.getByRole("button", { name: "Add model" }).click()

  await dialog.getByRole("combobox", { name: "Reasoning" }).click()
  await page.getByRole("option", { name: "Override client" }).click()
  const effort = dialog.getByRole("combobox", { name: "Effort" })
  await dialog.getByText("Additional payload", { exact: true }).click()
  const json = dialog.getByRole("textbox", { name: /Custom payload for/ })
  await json.fill('{"temperature":0.4}')
  await dialog.getByRole("button", { name: "Format JSON" }).click()
  await expect(json).toHaveValue('{\n  "temperature": 0.4\n}')
  await dialog.getByRole("button", { name: "Clear", exact: true }).click()
  await expect(json).toHaveValue("")
  await json.fill("{")
  await dialog.getByRole("button", { name: "Collapse alias-target/target-model", exact: true }).click()
  await dialog.getByRole("button", { name: "Configure alias-target/target-model", exact: true }).click()
  await expect(json).toBeVisible()
  await json.fill("{}")
  await effort.fill("custom-reasoning-level")
  await expect(effort).toHaveValue("custom-reasoning-level")
  await effort.fill("")
  await effort.click()
  await page.getByRole("option", { name: "xhigh", exact: true }).click()
  await expect(effort).toHaveValue("xhigh")
  await effort.fill("custom-reasoning-level")
  await expect(effort).toHaveValue("custom-reasoning-level")
})
