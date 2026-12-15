import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router"
import { DashboardRouteSkeleton } from "../../apps/console/src/frontend/route-skeleton"
import { AiContentSkeleton } from "../../packages/gateway-ai/src/web/skeletons"

test("realtime route fallback and inline loading show the calling page layout", () => {
  const fallback = renderToStaticMarkup(<MemoryRouter initialEntries={["/dashboard/ai/realtime"]}><DashboardRouteSkeleton /></MemoryRouter>)
  const inline = renderToStaticMarkup(<AiContentSkeleton variant="realtime" />)
  for (const markup of [fallback, inline]) {
    expect(markup).toContain('data-variant="realtime"')
    const sections = ["Voice &amp; Calling", "Account voice", "Connect an app", "Built-in models", "Session options", "API endpoints", "Active calls"]
    let previous = -1
    for (const label of sections) {
      const position = markup.indexOf(label)
      expect(position).toBeGreaterThan(previous)
      previous = position
    }
    for (const label of ["Base URL", "Gateway ID", "Provider ID", "Status"]) expect(markup).toContain(label)
    expect(markup).not.toContain("Preview catalog")
    expect(markup).not.toContain("<button")
  }
})
