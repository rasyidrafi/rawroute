import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router"
import { DashboardRouteSkeleton } from "../../apps/console/src/frontend/route-skeleton"
import { AiContentSkeleton } from "../../packages/gateway-ai/src/web/skeletons"

test("provider route and inline loading include the catalog model controls", () => {
  const fallback = renderToStaticMarkup(<MemoryRouter initialEntries={["/dashboard/ai/providers/example"]}><DashboardRouteSkeleton /></MemoryRouter>)
  const inline = renderToStaticMarkup(<AiContentSkeleton variant="provider-detail" />)
  for (const markup of [fallback, inline]) {
    expect(markup).toContain("Search provider models")
    expect(markup).toContain("Provider model ID")
    for (const label of ["Model pagination", "Link catalog", "Add model", "Filter by status", "Filter by source", "Enable selected", "Disable selected", "Select all visible models", "Provider protocol"]) {
      expect(markup).toContain(label)
    }
    expect(markup.split('aria-label="Loading provider models"')[1].split("</table>")[0].match(/role="checkbox"/g)).toHaveLength(7)
    expect(markup).not.toContain("Preview data")
  }
})

test("Codex loading keeps its own actions and columns", () => {
  const markup = renderToStaticMarkup(<AiContentSkeleton variant="codex-detail" />)
  expect(markup).toContain("Refresh models")
  expect(markup).not.toContain("Built-in voice and screen models")
  expect(markup).not.toContain("Loading built-in realtime models")
  expect(markup).not.toContain("Link catalog")
  expect(markup).not.toContain("Select all visible models")
  expect(markup).not.toContain("Filter by source")
})
