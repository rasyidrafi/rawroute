import { expect, test as base } from "@playwright/test"

// Opt in by importing this test instead of the Playwright test. Authentication
// still uses the real API and the browser receives the real session cookie.
export const test = base.extend<{ authenticated: void }>({
  authenticated: [async ({ page, baseURL }, use) => {
    // Never send the test credentials to a remote deployment.
    if (baseURL !== "http://127.0.0.1:3100") throw new Error("Authenticated fixture requires the isolated Playwright server.")
    let login = await page.request.post("/api/auth/login", { data: { password: "123456" } })
    if (!login.ok()) login = await page.request.post("/api/auth/login", { data: { password: "private-password" } })
    expect(login.ok()).toBe(true)
    if ((await (await page.request.get("/api/admin/account")).json()).mustChangePassword) {
      expect((await page.request.post("/api/admin/account/password", { data: { password: "private-password" } })).ok()).toBe(true)
    }
    await use()
  }, { auto: true }],
})

export { expect } from "@playwright/test"
