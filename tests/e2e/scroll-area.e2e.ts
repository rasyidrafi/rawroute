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

let firstProviderId = ""

async function saveProvider(page: Page, index: number) {
  const prefix = `provider-${index}`
  const providers = await page.request.get("/api/admin/providers", { headers: { "x-rawroute-workspace-id": "default" } })
  expect(providers.ok()).toBe(true)
  const existing = ((await providers.json()).providers as Array<{ id: string; prefix: string }>).find((provider) => provider.prefix === prefix)
  const response = await page.request.post("/api/admin/providers", { headers: { "x-rawroute-workspace-id": "default" },
    data: {
      provider: {
        ...(existing ? { originalId: existing.id } : {}),
        name: `Provider ${index}`,
        prefix,
        baseUrl: "https://example.com/v1",
        protocol: "openai-chat",
        authType: "none",
        headers: {},
      },
    },
  })
  expect(response.ok()).toBe(true)
  return (await response.json()).providerId as string
}

async function expectWheelScrolls(viewport: ReturnType<Page["locator"]>) {
  const dimensions = await viewport.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }))
  expect(dimensions.scrollHeight).toBeGreaterThan(dimensions.clientHeight)

  await viewport.hover()
  await viewport.page().mouse.wheel(0, 600)
  await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
}

test.beforeEach(async ({ page }) => {
  await authenticate(page)
  firstProviderId = await saveProvider(page, 0)
  for (let index = 1; index < 24; index += 1) await saveProvider(page, index)
})

test("console stays fixed-height and scrolls its log content", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto("/dashboard/logs")

  const main = page.locator('main[class*="100svh"]')
  const consoleArea = page.locator('[data-slot="card"]', { hasText: "Console Log" }).locator('[data-slot="scroll-area"]')
  const viewport = consoleArea.locator('[data-slot="scroll-area-viewport"]')

  await expect(consoleArea).toBeVisible()
  await expect(page.getByLabel("Console log entries")).toHaveAttribute("aria-busy", "false")
  await expect.poll(() => main.evaluate((element) => element.getBoundingClientRect().bottom)).toBeLessThanOrEqual(720)
  await expectWheelScrolls(viewport)

  await page.setViewportSize({ width: 390, height: 667 })
  await expect.poll(() => main.evaluate((element) => element.getBoundingClientRect().bottom)).toBeLessThanOrEqual(667)
  await viewport.evaluate((element) => { element.scrollTop = 0 })
  await expectWheelScrolls(viewport)
})

test("provider dialog and protocol select remain usable in a short viewport", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 500 })
  await page.goto(`/dashboard/ai/providers/${firstProviderId}`)
  await page.getByRole("button", { name: "Edit", exact: true }).click()

  const dialog = page.getByRole("dialog")
  const dialogViewport = dialog.locator('[data-slot="scroll-area-viewport"]').first()
  await expect(dialog).toBeVisible()
  const footer = dialog.locator('[data-slot="dialog-footer"]')
  const footerEdgeOffset = () => footer.evaluate(element => Math.abs(element.getBoundingClientRect().bottom - element.closest('[data-slot="dialog-content"]')!.getBoundingClientRect().bottom))
  await expect(footer).toBeInViewport({ ratio: 1 })
  await expect.poll(footerEdgeOffset).toBeLessThanOrEqual(1)
  await expectWheelScrolls(dialogViewport)
  // Compare the footer with the dialog's own bottom edge because the opening zoom
  // animation scales the whole popup. Sampling the middle of the content keeps the
  // check meaningful: a footer scrolling with the content would drop below the
  // dialog edge instead of staying pinned to it.
  await dialogViewport.evaluate(element => { element.scrollTop = (element.scrollHeight - element.clientHeight) / 2 })
  await expect.poll(() => dialogViewport.evaluate(element => element.scrollTop > 0 && element.scrollTop < element.scrollHeight - element.clientHeight)).toBe(true)
  await expect.poll(footerEdgeOffset).toBeLessThanOrEqual(1)
  await expect(footer).toBeInViewport({ ratio: 1 })

  await dialogViewport.evaluate((element) => { element.scrollTop = 0 })
  await dialog.locator('[data-slot="select-trigger"]').first().click()
  const select = page.locator('[data-slot="select-content"]')
  const selectViewport = select.locator('[data-slot="scroll-area-viewport"]')
  await expect(select).toBeVisible()
  const finalProtocol = page.getByRole("option", { name: "Anthropic Messages" })
  const selectDimensions = await selectViewport.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }))
  if (selectDimensions.scrollHeight > selectDimensions.clientHeight) {
    await selectViewport.hover()
    await selectViewport.page().mouse.wheel(0, 600)
    await expect.poll(() => selectViewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  }
  await expect(finalProtocol).toBeVisible()
  await finalProtocol.click()
  await expect(dialog.locator('[data-slot="select-trigger"]').first()).toContainText("Anthropic")
})

test("dropdown menu interaction survives ScrollArea composition", async ({ page }) => {
  await page.goto(`/dashboard/ai/providers/${firstProviderId}`)
  await expect(page.getByText("Provider details")).toBeVisible()
  await page.getByRole("button", { name: /RawRoute/ }).first().click()
  await page.getByRole("menuitemradio", { name: "Tool Gateway", exact: true }).click()
  await expect(page).toHaveURL(/\/dashboard\/tools\/overview$/)
})

test("wide model tables use horizontal ScrollArea scrolling", async ({ page }) => {
  const response = await page.request.post(`/api/admin/providers/${firstProviderId}/models`, { headers: { "x-rawroute-workspace-id": "default" },
    data: {
      model: {
        gatewayModelId: "model-with-an-intentionally-long-suffix-name",
        name: "Wide model",
        upstreamModel: `upstream-${"x".repeat(140)}`,
      },
    },
  })
  expect(response.ok()).toBe(true)

  await page.setViewportSize({ width: 600, height: 700 })
  await page.goto(`/dashboard/ai/providers/${firstProviderId}`)
  await expect(page.getByText("Wide model", { exact: true })).toBeVisible()
  const modelCard = page.locator('[data-slot="card"]').filter({ has: page.locator('[data-slot="card-title"]', { hasText: /^Models$/ }) })
  const viewport = modelCard.locator('[data-slot="table-container"] [data-slot="scroll-area-viewport"]')
  const dimensions = await viewport.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }))
  expect(dimensions.scrollWidth).toBeGreaterThan(dimensions.clientWidth)
  await viewport.evaluate((element) => { element.scrollLeft = element.scrollWidth })
  await expect.poll(() => viewport.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
})

test("native page, list, code and textarea scrollbars match ScrollArea in both themes", async ({ page }) => {
  await page.goto(`/dashboard/ai/providers/${firstProviderId}`)
  await expect(page.getByText("Provider details")).toBeVisible()
  // Exercise native scrolling without coupling the theme contract to one feature.
  await page.evaluate(() => {
    const fixture = document.createElement("section")
    fixture.id = "native-scroll-fixture"
    for (const tag of ["div", "pre", "textarea"]) {
      const scroller = document.createElement(tag)
      scroller.style.cssText = "width:180px;height:100px;overflow:auto;white-space:pre;flex-shrink:0"
      scroller.textContent = Array.from({ length: 40 }, () => "Long scrollable content ".repeat(20)).join("\n")
      fixture.append(scroller)
    }
    document.body.append(fixture)
  })
  for (const dark of [false, true]) {
    await page.evaluate(value => document.documentElement.classList.toggle("dark", value), dark)
    const styles = await page.locator("html, #native-scroll-fixture > *").evaluateAll(elements => elements.map(element => {
      const thumb = getComputedStyle(element, "::-webkit-scrollbar-thumb")
      const bar = getComputedStyle(element, "::-webkit-scrollbar")
      const button = getComputedStyle(element, "::-webkit-scrollbar-button")
      const swatch = document.createElement("span")
      swatch.style.backgroundColor = getComputedStyle(element).getPropertyValue("--border")
      document.body.append(swatch)
      const expectedColor = getComputedStyle(swatch).backgroundColor
      swatch.remove()
      return { width: bar.width, height: bar.height, color: thumb.backgroundColor, radius: thumb.borderRadius, buttons: button.display, expectedColor }
    }))
    for (const style of styles) {
      expect(style.width).toBe("10px")
      expect(style.height).toBe("10px")
      expect(style.color).toBe(style.expectedColor)
      expect(style.radius).toBe("9999px")
      expect(style.buttons).toBe("none")
    }
  }
  for (const scroller of await page.locator("#native-scroll-fixture > *").all()) {
    await scroller.evaluate(element => { element.scrollTop = 50; element.scrollLeft = 50 })
    expect(await scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
    expect(await scroller.evaluate(element => element.scrollLeft)).toBeGreaterThan(0)
  }
})
