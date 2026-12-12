import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { CatalogDiscount, SubscriberAllowance } from "../../src/web/components/catalog-discount"

test("discount distinguishes component prices and disappears after expiry", () => {
  const list = { inputMicrosPerMillion: 1, outputMicrosPerMillion: 2, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
  const render = (output: number, end = Date.now() + 60_000) => renderToStaticMarkup(
    <CatalogDiscount promotion={{ endsAt: new Date(end).toISOString(), list, discounts: { input: 50, output, cache_read: 50 } }} />,
  )
  expect(render(40)).toContain("Up to 50% off")
  expect(render(40)).toContain("Output 40%")
  expect(render(50)).toContain(">50% off<")
  expect(render(50, Date.now())).toBe("")
})

test("offers do not invent percentages and expire without a list price", () => {
  const render = (endsAt?: string) => renderToStaticMarkup(<CatalogDiscount offer={{ kind: endsAt ? "free" : "discount", endsAt }} />)
  expect(render()).toContain(">Discounted<")
  expect(renderToStaticMarkup(<CatalogDiscount offer={{ kind: "discount", staleAt: "2000-01-01T00:00:00Z" }} />)).toBe("")
  expect(render("2099-01-01T00:00:00Z")).toContain(">Free offer<")
  expect(render("2000-01-01T00:00:00Z")).toBe("")
})

test("undated Nous discounts show verified savings without claiming an end date", () => {
  const html = renderToStaticMarkup(<CatalogDiscount offer={{ kind: "discount", staleAt: "2099-01-01T00:00:00Z",
    discounts: { input: 90, output: 90 } }} />)
  expect(html).toContain(">90% off<")
  expect(html).not.toContain("Ends")
})

test("Kenari subscriber allowance identifies the workspace and expires independently", () => {
  const render = (endsAt: string) => renderToStaticMarkup(<SubscriberAllowance perk={{ dailyTokens: 10_000_000, endsAt }} />)
  const markup = render("2099-12-18T00:00:00Z")
  expect(markup).toContain("Subscribers · 10M free tokens/day")
  expect(markup).toContain("per workspace")
  expect(markup).toContain("07:00 WIB")
  expect(render("2000-12-18T00:00:00Z")).toBe("")
})
