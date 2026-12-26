import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { getDashboardPayload, getOverviewPayload, recordUsageEvent, resetAnalyticsForTests } from "./analytics"
import { _resetMemoryBackend } from "./store"
import { configurePlatformServer } from "@rawroute/platform/server/runtime"

test("dashboard preserves tied dimension order and exact totals across changing bucket sizes", async () => {
  const backend = process.env.STORAGE_BACKEND
  process.env.STORAGE_BACKEND = "memory"
  try {
    configurePlatformServer({ identity: { initialize: () => {}, changed: () => {} }, participants: [] })
    _resetMemoryBackend()
    resetAnalyticsForTests()
    await runInWorkspace({ id: "dashboard-order" }, async () => {
      const expected: string[] = []
      const digest = (id: string) => createHash("sha256").update(`${id}:model-${id}`).digest("hex")
      for (const [day, size] of [40, 2, 1, 24].entries()) {
        const at = `2026-01-${10 + day}T12:00:00.000Z`
        const ids = Array.from({ length: size }, (_, index) => `${day}-${index}`)
        for (const id of ids) {
          await recordUsageEvent({
            id, gatewayKeyId: id, gatewayModelId: `model-${id}`, protocol: "openai-chat",
            startedAt: at, completedAt: at, status: 200, durationMs: 1,
            inputTokens: 3, outputTokens: 4, totalTokens: 7, cacheReadTokens: 0, cacheCreationTokens: 0,
            costMicros: 123456789, pricingConfidence: "exact", usageAvailable: true,
          }, null)
        }
        expected.push(...ids.sort((a, b) => digest(a).localeCompare(digest(b))))
      }
      const usage = await getDashboardPayload({ preset: "custom", from: "2026-01-08", to: "2026-01-15", granularity: "daily" })
      const overview = await getOverviewPayload({ from: "2026-01-08T00:00:00.000Z", to: "2026-01-16T00:00:00.000Z" })
      for (const payload of [usage, overview]) {
        expect(payload.keys.map(key => key.id)).toEqual(expected)
        expect(payload.summary).toMatchObject({ requests: 67, activeKeys: 67, costMicros: 67 * 123456789, tokens: 67 * 7 })
        expect(payload.trend.filter(point => point.requests).map(point => point.costMicros)).toEqual([40, 2, 1, 24].map(size => size * 123456789))
      }
      const models = expected.map(id => `model-${id}`)
      expect(usage.models.map(row => row.model)).toEqual(models)
      expect(overview.models.map(row => row.model)).toEqual(models.sort((a, b) => a.localeCompare(b)))
    })
  } finally {
    resetAnalyticsForTests()
    if (backend === undefined) delete process.env.STORAGE_BACKEND
    else process.env.STORAGE_BACKEND = backend
  }
})
