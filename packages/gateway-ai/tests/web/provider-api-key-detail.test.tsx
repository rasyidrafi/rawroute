import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { AiContentSkeleton } from "../../src/web/skeletons"
import { providerApiKeyPagePath, providerPagePath } from "../../src/contracts/pages"

test("detail page links are built from owner metadata per provider and key", () => {
  expect(providerApiKeyPagePath("prov id", "key/id")).toBe("/dashboard/ai/providers/prov%20id/api-keys/key%2Fid")
  expect(providerPagePath("prov id")).toContain("/dashboard/ai/providers/")
})

test("route loading skeleton matches the account layout", () => {
  const markup = renderToStaticMarkup(<AiContentSkeleton variant="provider-key-detail" />)
  expect(markup).toContain("Available balance")
  expect(markup).toContain("Plan limits")
  expect(markup).toContain("Usage")
  expect(markup).toContain('aria-busy="true"')
  expect(markup).not.toContain("Preview data")
  expect(markup).not.toContain("Indie")
  expect(markup).not.toContain("Rp 5")
})
