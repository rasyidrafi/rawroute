import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router"
import { DashboardRouteSkeleton } from "../../apps/console/src/frontend/route-skeleton"
import { AiContentSkeleton } from "../../packages/gateway-ai/src/web/skeletons"

test("realtime route fallback and inline loading show the call table", () => {
  const fallback = renderToStaticMarkup(<MemoryRouter initialEntries={["/dashboard/ai/realtime"]}><DashboardRouteSkeleton /></MemoryRouter>)
  const inline = renderToStaticMarkup(<AiContentSkeleton variant="realtime" />)
  for (const markup of [fallback, inline]) {
    expect(markup).toContain('data-variant="realtime"')
    for (const label of ["Realtime calls", "Refresh", "API key", "Account", "Status", "Duration"]) expect(markup).toContain(label)
    expect(markup).not.toContain("No realtime calls")
  }
})
