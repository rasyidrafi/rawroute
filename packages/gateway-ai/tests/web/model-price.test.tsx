import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ModelPrice } from "../../src/web/components/model-price"
import type { ModelPriceSummary } from "../../src/contracts/model-editor"

const render = (price: ModelPriceSummary | undefined) => renderToStaticMarkup(<ModelPrice price={price} />)

test("unconfigured price renders the muted placeholder", () => {
  const html = render(undefined)
  expect(html).toContain("Not priced")
  expect(html).toContain("text-muted-foreground")
})

test("plain price renders USD input and output without a strikethrough", () => {
  const html = render({ inputMicrosPerMillion: 2_500_000, outputMicrosPerMillion: 8_000_000 })
  expect(html).toContain("$2.50 / $8")
  expect(html).not.toContain("line-through")
})

test("promotion strikes through the list price above the discounted price", () => {
  const future = new Date(Date.now() + 60_000).toISOString()
  const html = render({
    inputMicrosPerMillion: 1_250_000,
    outputMicrosPerMillion: 4_000_000,
    listInputMicrosPerMillion: 2_500_000,
    listOutputMicrosPerMillion: 8_000_000,
    promotionEndsAt: future,
  })
  expect(html).toContain("$2.50 / $8")
  expect(html).toContain("$1.25 / $4")
  expect(html).toContain("line-through")
  expect(html.indexOf("$2.50")).toBeLessThan(html.indexOf("$1.25"))
})

test("expired promotion falls back to the list price", () => {
  const html = render({
    inputMicrosPerMillion: 1_250_000,
    outputMicrosPerMillion: 4_000_000,
    listInputMicrosPerMillion: 2_500_000,
    listOutputMicrosPerMillion: 8_000_000,
    promotionEndsAt: "2000-01-01T00:00:00.000Z",
  })
  expect(html).toContain("$2.50 / $8")
  expect(html).not.toContain("$1.25 / $4")
  expect(html).not.toContain("line-through")
})

test("undated savings hide the comparison after freshness expires without changing the actual price", () => {
  const price = { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000 }
  const list = { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 4_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }
  const show = (staleAt: string) => renderToStaticMarkup(<ModelPrice price={price} offer={{ kind: "discount", list, staleAt }} />)
  expect(show("2099-01-01T00:00:00Z")).toContain("$2 / $4")
  expect(show("2000-01-01T00:00:00Z")).not.toContain("line-through")
  expect(show("2000-01-01T00:00:00Z")).toContain("$1 / $2")
})
