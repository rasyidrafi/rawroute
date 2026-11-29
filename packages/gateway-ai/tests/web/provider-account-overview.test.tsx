import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ProviderAccountOverview } from "../../src/web/components/provider-account-overview"
import type { ProviderAccount } from "../../src/contracts/provider-account"

test("renders only present fields and keeps catalog value distinct from charge", () => {
  const markup = renderToStaticMarkup(<ProviderAccountOverview account={{
    plan: "Indie",
    available: "Rp 5",
    windows: [{ label: "Weekly", used: "Rp 12,000", limit: "Rp 75,000", percent: 16, resets: "2026-10-13T07:12:00Z" }],
    requests: "240",
    charge: "Rp 15.40",
    catalogValue: "Rp 24.30",
  }} />)
  expect(markup).toContain("Available balance")
  expect(markup).toContain("Plan limits")
  expect(markup).toContain("Charged")
  expect(markup).toContain("Catalog value")
  expect(markup).not.toContain("Last 30 days")
  expect(markup).toContain("not necessarily the amount charged")
  expect(markup).not.toContain("Total balance")
  expect(markup).not.toContain("Reserved")
})

test("absent usage is not zero and absent sections stay absent", () => {
  const markup = renderToStaticMarkup(<ProviderAccountOverview account={{ available: "Rp 0" }} />)
  expect(markup).toContain("Available balance")
  expect(markup).not.toContain("Usage")
  expect(markup).not.toContain("Plan limits")
  expect(markup).not.toContain("Requests")
})

test("usage range shows actual returned window and key scope", () => {
  const account: ProviderAccount = {
    usageScope: "visible-to-key",
    usageWindow: { start: "2026-09-24T00:00:00.000Z", end: "2026-09-26T00:00:00.000Z" },
    requests: "7",
  }
  const markup = renderToStaticMarkup(<ProviderAccountOverview account={account} />)
  expect(markup).toContain("Visible to this key")
  expect(markup).toContain("24 Sept 2026")
  expect(markup).toContain("26 Sept 2026")
})

test("section errors surface while successful sections stay visible", () => {
  const account: ProviderAccount = { plan: "Indie", requests: "240", usageWindow: { start: "2026-09-24T00:00:00.000Z", end: "2026-09-26T00:00:00.000Z" } }
  const markup = renderToStaticMarkup(<ProviderAccountOverview account={account} sectionErrors={[{ section: "balance", status: 429, code: "rate_limit_exceeded", message: "rate" }]} />)
  expect(markup).toContain("Balance unavailable")
  expect(markup).toContain("Indie")
  expect(markup).toContain("240")
})

test("usage label never claims whole-account scope", () => {
  const account: ProviderAccount = { usageScope: "visible-to-key", usageWindow: { start: "2026-09-24T00:00:00.000Z", end: "2026-09-26T00:00:00.000Z" }, requests: "7" }
  const markup = renderToStaticMarkup(<ProviderAccountOverview account={account} />)
  expect(markup).toContain("Visible to this key")
  expect(markup).not.toContain("Whole account")
  expect(markup).not.toContain("This key only")
})

test("quota progressbar exposes used percent and reset", () => {
  const account: ProviderAccount = { windows: [{ label: "Monthly", used: "Rp 1", limit: "Rp 4", percent: 25, resets: "2026-11-07T00:00:00Z" }] }
  const markup = renderToStaticMarkup(<ProviderAccountOverview account={account} />)
  expect(markup).toContain('aria-label="Monthly used"')
  expect(markup).toContain('aria-valuenow="25"')
  expect(markup).toContain("Resets")
})

test("percentage-only windows use full width and authoritative statuses", () => {
  const markup = renderToStaticMarkup(<ProviderAccountOverview refreshing account={{ windows: [
    { label: "Pass", percent: 100 },
    { label: "Free models", percent: 20, status: "disabled" },
  ] }} />)
  expect(markup).toContain("md:grid-cols-2")
  expect(markup).not.toContain("xl:grid-cols-[1fr_2fr]")
  expect(markup).toContain("Free models disabled")
  expect(markup).not.toContain("Allowance exhausted")
  expect(markup).not.toContain("Requests")
  expect(markup).toContain('aria-busy="true"')
})
