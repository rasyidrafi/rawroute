import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ProviderAccountOverview } from "../../src/web/components/provider-account-overview"
import { formatAccount } from "../../src/server/provider-account/format"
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

test("private model access remains visible when a browser session expires", () => {
  const markup = renderToStaticMarkup(<ProviderAccountOverview account={{ accessibleModels: ["model-one"] }}
    sectionErrors={[{ section: "balance", status: 401, code: "session_rejected", message: "private message" }]} />)
  expect(markup).toContain("Models available to this key (1)")
  expect(markup).toContain("model-one")
  expect(markup).toContain("Update the session cookie")
  expect(markup).not.toContain("private message")
  expect(markup).not.toContain("Plan limits")
})

test("a management balance and total charges are labeled as organization-wide", () => {
  const markup = renderToStaticMarkup(<ProviderAccountOverview account={{ usageScope: "organization", available: "12 USD", charge: "5 USD" }} />)
  expect(markup).toContain("Organization credit balance")
  expect(markup).toContain("Organization total across all keys")
  expect(markup).not.toContain("Visible to this key")
})

test("formats account notes, period end and repeated quota windows with expiry text", () => {
  const account = formatAccount({
    note: "Credits renew at the end of the period.",
    periodEndsAt: "2026-12-30T08:02:05.000Z",
    windows: [
      { label: "Credits", expiresText: "2026-12-20 13:18:18" },
      { label: "Credits", expiresText: "2026-12-25 13:18:18", remaining: 50, unit: "credits" },
    ],
  })
  const markup = renderToStaticMarkup(<ProviderAccountOverview account={account} />)
  expect(markup).toContain("Credits renew at the end of the period.")
  expect(markup).toContain("Plan period ends 30 Dec 2026")
  expect(markup).toContain("Expires 2026-12-20 13:18:18")
  expect(markup).toContain("Expires 2026-12-25 13:18:18")
  expect(markup).toContain("50 credits remaining")
})

test("labels snapshot capture dates by scope and section", () => {
  const markup = renderToStaticMarkup(<ProviderAccountOverview account={{}} provenance={{
    balance: { access: "snapshot", scope: "account", capturedAt: "2026-12-10T08:02:05.000Z" },
    quota: { access: "snapshot", scope: "account", capturedAt: "2026-12-10T08:02:05.000Z" },
    offers: { access: "snapshot", scope: "key", capturedAt: "2026-12-11T08:02:05.000Z" },
    usage: { access: "management", scope: "organization", capturedAt: "2026-12-11T08:02:05.000Z" },
  }} />)
  expect(markup).toContain("Shared account snapshot captured 10 Dec 2026")
  expect(markup).toContain("Balance, Quota")
  expect(markup).toContain("This key snapshot captured 11 Dec 2026")
  expect(markup).toContain("Private offers")
  expect(markup).not.toContain("Organization snapshot")
})

test("shows current private offers separately from usage and omits expired offers", () => {
  const endsAt = new Date(Date.now() + 86_400_000).toISOString()
  const account = formatAccount({
    charge: 5,
    catalogValue: 9,
    offers: [
      { name: "Account promotion", state: "claimable", percent: 15, models: ["eligible-model"], endsAt },
      { name: "Joined promotion", state: "joined", models: [], endsAt },
      { name: "Automatic promotion", state: "automatic", models: [], endsAt },
      { name: "Unavailable promotion", state: "unavailable", models: [], endsAt },
      { name: "Expired promotion", state: "automatic", models: [], endsAt: "2020-01-01T00:00:00Z" },
    ],
  })
  const markup = renderToStaticMarkup(<ProviderAccountOverview account={account} />)
  expect(markup).toContain('aria-label="Private offers"')
  expect(markup).toContain("Catalog value")
  expect(markup).toContain("Available to claim")
  expect(markup).toContain("15% off")
  expect(markup).toContain("eligible-model")
  expect(markup).toContain(">Joined<")
  expect(markup).toContain(">Automatic<")
  expect(markup).toContain(">Unavailable<")
  expect(markup).not.toContain("Expired promotion")
  expect(markup).not.toContain("<button")
  expect(markup).not.toContain("<a ")
  expect(renderToStaticMarkup(<ProviderAccountOverview account={{ offers: account.offers?.slice(-1) }} />))
    .not.toContain("Private offers")
})

test("daily subscriber tokens disappear when the snapshot goes stale", () => {
  const render = (staleAt: string) => renderToStaticMarkup(<ProviderAccountOverview account={formatAccount({
    offers: [{ name: "Qwen perk", state: "automatic", models: ["qwen4-35b-a3b-uncensored"], endsAt: "2099-12-18T00:00:00Z",
      daily: { limit: 10_000_000, remaining: 1234, resets: "2099-12-13T00:00:00Z", staleAt } }],
  })} />)
  expect(render("2099-12-12T12:00:00Z")).toContain("1,234 of 10,000,000 free tokens remaining")
  expect(render("2000-01-01T00:00:00Z")).not.toContain("Qwen perk")
})
