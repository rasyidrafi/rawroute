import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { CatalogDiscount } from "./catalog-discount"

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
