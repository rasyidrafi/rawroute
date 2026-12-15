import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { Popover } from "@rawroute/ui/popover"
import { SubscriptionDetails } from "../../src/web/components/codex-subscription"

const now = Date.parse("2026-12-15T00:00:00Z")
const usage = { planType: "free", fiveHour: { usedPercent: 20, remainingPercent: 80, resetAt: "2027-01-01T00:00:00Z" }, weekly: null, fetchedAt: null, stale: false }

test("active renewing plans show conditional scenarios without calling payment past due", () => {
  const html = renderToStaticMarkup(<Popover><SubscriptionDetails now={now} data={{ plan: "plus", active: true, delinquent: false, renews: true, periodEnd: "2099-01-01T00:00:00Z" }} /></Popover>)
  expect(html).toContain("If renewal fails")
  expect(html).toContain("2099-01-15T00:00:00.000Z")
  expect(html).toContain("28 days")
  expect(html).not.toContain(">Past due<")
})

test("past due plans retain reported and estimated grace deadlines", () => {
  const estimated = renderToStaticMarkup(<Popover><SubscriptionDetails now={now} data={{ active: true, delinquent: true, dueAt: "2026-12-01T00:00:00Z", inferredDue: true }} /></Popover>)
  expect(estimated).toContain("Past due")
  expect(estimated).toContain("2026-12-15T00:00:00.000Z")
  const reported = renderToStaticMarkup(<Popover><SubscriptionDetails now={now} data={{ delinquent: true, graceEnd: "2026-12-30T00:00:00Z" }} /></Popover>)
  expect(reported).toContain("2026-12-30T00:00:00Z")
  expect(reported).not.toContain("14 days")
})

test("free usage is useful without inventing billing or missing quota", () => {
  const html = renderToStaticMarkup(<Popover><SubscriptionDetails now={now} usage={usage} /></Popover>)
  expect(html).toContain(">free<")
  expect(html).toContain("Not applicable")
  expect(html).toContain("80%")
  expect(html).toContain("2027-01-01T00:00:00Z")
  expect(html).toContain("Unknown")
  expect(html).not.toContain("If renewal fails")
})

test("unknown and nonrenewing plans do not invent scenarios", () => {
  for (const data of [{}, { active: true, delinquent: false, renews: false, periodEnd: "2099-01-01T00:00:00Z" }]) {
    const html = renderToStaticMarkup(<Popover><SubscriptionDetails now={now} data={data} /></Popover>)
    expect(html).toContain("Unknown")
    expect(html).not.toContain("14 days")
  }
})

test("renewal estimates require a valid period end after the current time", () => {
  for (const periodEnd of ["2026-12-14T00:00:00Z", "2026-12-15T00:00:00Z", "invalid"]) {
    const html = renderToStaticMarkup(<Popover><SubscriptionDetails now={now} data={{ plan: "plus", active: true, delinquent: false, renews: true, periodEnd }} /></Popover>)
    expect(html).not.toContain("If renewal fails")
    expect(html).not.toContain("14 days")
  }
})
