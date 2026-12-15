import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { CodexPlanBadge, CodexQuotaTableCell } from "../../src/web/components/codex-quota"

test("hides the old exhausted percentage while a redeemed quota refreshes", () => {
  const markup = renderToStaticMarkup(<CodexQuotaTableCell loading={false} accountUsage={{ fiveHour: null, weekly: { usedPercent: 100, remainingPercent: 0 }, fetchedAt: null, stale: false, refreshPending: true }} />)
  expect(markup).toContain("Refreshing quota…")
  expect(markup).not.toContain("0%")
})

test("renders the reported Free plan even when quota windows are unavailable", () => {
  const markup = renderToStaticMarkup(<CodexPlanBadge loading={false} accountUsage={{ planType: "free", fiveHour: null, weekly: null, fetchedAt: "2026-10-21T00:00:00Z", stale: false }} />)
  expect(markup).toContain(">Free</span>")
  expect(markup).not.toContain("Plus")
})

test("distinguishes unknown, loading, and stale plans", () => {
  expect(renderToStaticMarkup(<CodexPlanBadge loading={false} />)).toContain(">Unknown</span>")
  expect(renderToStaticMarkup(<CodexPlanBadge loading />)).toContain("Loading plan")
  expect(renderToStaticMarkup(<CodexPlanBadge loading={false} accountUsage={{ planType: "plus", fiveHour: null, weekly: null, fetchedAt: "2026-10-21T00:00:00Z", stale: true }} />)).toContain("Plus · stale")
})

test("explains missing usage without assuming Free plan limits", () => {
  const accountUsage = { planType: "free", fiveHour: null, weekly: null, fetchedAt: "2026-10-21T00:00:00Z", stale: false }
  const markup = renderToStaticMarkup(<CodexQuotaTableCell loading={false} accountUsage={accountUsage} />)
  expect(markup).toContain("Usage limits not reported")
  expect(markup).not.toContain("%")
  expect(renderToStaticMarkup(<CodexQuotaTableCell loading={false} />)).toContain("Usage unavailable")
  expect(renderToStaticMarkup(<CodexQuotaTableCell loading={false} error="Usage check failed" />)).toContain("Usage check failed")
})

test("shows reported windows and stale data alongside an error", () => {
  const accountUsage = { fiveHour: { usedPercent: 10, remainingPercent: 90, resetAt: "2999-01-01T00:00:00Z" }, weekly: { usedPercent: 25, remainingPercent: 75 }, fetchedAt: "2026-10-21T00:00:00Z", stale: true, error: "Usage check failed" }
  const markup = renderToStaticMarkup(<CodexQuotaTableCell loading={false} accountUsage={accountUsage} />)
  for (const text of ["5 hour", "90%", "resets in", "Weekly", "75%", "earlier check", "Usage check failed"]) expect(markup).toContain(text)
})

test("shows a single reported window without inventing another", () => {
  const markup = renderToStaticMarkup(<CodexQuotaTableCell loading={false} accountUsage={{ fiveHour: null, weekly: { usedPercent: 8, remainingPercent: 92 }, fetchedAt: null, stale: false }} />)
  expect(markup).toContain("Weekly")
  expect(markup).toContain("92%")
  expect(markup).not.toContain("5 hour")
})

test("shows partial windows, actual duration, and estimated resets", () => {
  const markup = renderToStaticMarkup(<CodexQuotaTableCell loading={false} accountUsage={{ fiveHour: null, weekly: null, fetchedAt: null, stale: false, displayWindows: [
    { source: "primary", windowSeconds: 10800, remainingPercent: 0, resetAt: "2999-01-01T00:00:00Z", resetEstimated: true },
    { source: "secondary", resetAt: "2999-01-01T00:00:00Z" },
  ] }} />)
  for (const text of ["3 hour", "0%", "Est. resets in", "Secondary", "Usage unknown"]) expect(markup).toContain(text)
  expect(markup).not.toContain("Weekly")
})

test("marks elapsed reset times without implying that a reset occurred", () => {
  const markup = renderToStaticMarkup(<CodexQuotaTableCell loading={false} accountUsage={{ fiveHour: null, weekly: null, fetchedAt: "2020-01-01T00:00:00Z", stale: true, error: "Check failed", displayWindows: [
    { source: "primary", resetAt: "2020-01-01T00:00:00Z", resetEstimated: true },
    { source: "secondary", resetAt: "2020-01-01T00:00:00Z" },
  ] }} />)
  expect(markup).toContain("Estimated reset time elapsed")
  expect(markup).toContain("Reset time elapsed")
  expect(markup).not.toContain("resets in now")
})
