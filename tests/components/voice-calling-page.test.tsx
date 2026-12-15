import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router"
import { SWRConfig } from "swr"
import { RealtimeView } from "../../packages/gateway-ai/src/web/components/realtime-view"

test("empty voice page links to Codex accounts and retains workspace calls", () => {
  const fallback = {
    "/api/admin/providers/codex": { apiKeys: [], models: [], provider: { id: "codex" } },
    "/api/admin/realtime": { calls: [], now: 0 },
  }
  const html = renderToStaticMarkup(<MemoryRouter><SWRConfig value={{ fallback }}><RealtimeView /></SWRConfig></MemoryRouter>)
  expect(html).toContain("Connect a Codex account")
  expect(html).toContain("Add Codex Account")
  expect(html).toContain('href="/dashboard/ai/codex-providers"')
  expect(html).toContain("Active calls")
  expect(html).not.toContain("Account scope")
})
