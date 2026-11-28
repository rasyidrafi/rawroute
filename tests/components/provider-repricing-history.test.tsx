import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import { HistoryCard, repricingHistoryRefreshInterval } from "../../packages/gateway-ai/src/web/components/provider-repricing-history"
import type { PricingJob } from "../../packages/gateway-ai/src/contracts/domain"

function job(status: PricingJob["status"]): PricingJob {
  return { id: "job", groupId: "", versionId: "version", status, totalEvents: 3, processedEvents: 1, updatedAt: "2020-01-01T00:00:00.000Z", modelId: "model" }
}

test("repricing history labels a superseded request without progress confusion", () => {
  const markup = renderToStaticMarkup(<HistoryCard jobs={[job("superseded")]} names={new Map([["model", "Model"]])} />)
  expect(markup).toContain("Superseded")
  expect(markup).toContain("Replaced by a newer repricing request.")
  expect(markup).toContain("1 / 3")
  expect(markup).not.toContain("Failed")
})

test("repricing history keeps completed requests unlabeled as replaced", () => {
  const markup = renderToStaticMarkup(<HistoryCard jobs={[job("completed")]} names={new Map([["model", "Model"]])} />)
  expect(markup).toContain("Completed")
  expect(markup).not.toContain("Replaced by a newer repricing request.")
})

test("repricing history polls only while a request is active", () => {
  for (const status of ["queued", "running"] as const) expect(repricingHistoryRefreshInterval([job(status)])).toBe(2000)
  for (const status of ["completed", "failed", "superseded"] as const) expect(repricingHistoryRefreshInterval([job(status)])).toBe(0)
  expect(repricingHistoryRefreshInterval()).toBe(0)
  expect(repricingHistoryRefreshInterval([])).toBe(0)
})
