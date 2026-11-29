import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router"
import { DashboardRouteSkeleton } from "../../apps/console/src/frontend/route-skeleton"
import { ProviderAccountOverview } from "../../packages/gateway-ai/src/web/components/provider-account-overview"
import { ProviderApiKeyDetailContent } from "../../packages/gateway-ai/src/web/components/provider-api-key-detail-view"
import { DashboardSWRProvider } from "@rawroute/platform/web"

const path = "/dashboard/ai/providers/provider/api-keys/key"

test("actual route fallback and inline loading render the same account overview layout", () => {
  const fallback = renderToStaticMarkup(<MemoryRouter initialEntries={[path]}><DashboardRouteSkeleton /></MemoryRouter>)
  const inline = renderToStaticMarkup(<MemoryRouter><DashboardSWRProvider><ProviderApiKeyDetailContent workspaceId="default" providerId="provider" apiKeyId="key" /></DashboardSWRProvider></MemoryRouter>)
  for (const markup of [fallback, inline]) {
    expect(markup).toContain('data-variant="provider-key-detail"')
    expect(markup).toContain("Available balance")
    expect(markup).toContain("Plan limits")
    expect(markup).toContain("Usage")
    expect(markup).toContain('aria-busy="true"')
    expect(markup).not.toContain("Preview data")
    expect(markup).not.toContain("Indie")
    expect(markup).not.toContain("Rp 5")
  }
})

test("loaded account overview keeps the shared section order and responsive columns", () => {
  const fallback = renderToStaticMarkup(<MemoryRouter initialEntries={[path]}><DashboardRouteSkeleton /></MemoryRouter>)
  const loaded = renderToStaticMarkup(<ProviderAccountOverview account={{
    plan: "Indie",
    available: "Rp 5",
    windows: [{ label: "Weekly", used: "Rp 12,000", limit: "Rp 75,000", percent: 16 }],
    requests: "240",
    inputTokens: "732K",
    outputTokens: "144K",
    charge: "Rp 15.40",
    catalogValue: "Rp 24.30",
    usageWindow: { start: "2026-09-24T00:00:00.000Z", end: "2026-09-26T00:00:00.000Z" },
  }} />)
  for (const markup of [fallback, loaded]) {
    expect(markup).toContain("Available balance")
    expect(markup).toContain("Plan limits")
    expect(markup).toContain("Usage")
    expect(markup).toContain("xl:grid-cols-[1fr_2fr]")
    expect(markup).toContain("lg:grid-cols-5")
  }
  const sectionOrder = ["Account overview", "Available balance", "Plan limits", "Usage"].map(label => loaded.indexOf(label))
  expect(sectionOrder).toEqual([...sectionOrder].sort((left, right) => left - right))
})
