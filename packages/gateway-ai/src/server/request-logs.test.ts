import { expect, test } from "bun:test"
import type { UsageEvent } from "../contracts/domain"
import { requestLogLatest, selectRequestLogGroups, type RequestLogQuery } from "./request-logs"

const at = (ms: number) => new Date(ms).toISOString()
const query: RequestLogQuery = { from: at(10), to: at(100), key: "", model: "", status: "all" }

function event(id: string, overrides: Partial<UsageEvent> = {}): UsageEvent {
  return {
    id, gatewayKeyId: "key", gatewayModelId: "model", protocol: "openai-chat",
    startedAt: at(0), completedAt: at(20), status: 200, durationMs: 20,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    totalTokens: 0, costMicros: 0, pricingConfidence: "exact", usageAvailable: true, ...overrides,
  }
}

test("keeps 25 groups and a probe, including ties across the cursor", () => {
  const events = Array.from({ length: 80 }, (_, i) => event(String(i + 100)))
  const input = [...events].reverse()
  input.push(event("newest", { completedAt: at(99) }), event("excluded", { completedAt: query.to }))
  expect(selectRequestLogGroups(input, query)).toEqual([input[80]!, ...events.slice(0, 25)])
  expect(selectRequestLogGroups(input, { ...query, after: { at: at(20), id: "123" } })).toEqual(events.slice(24, 50))
})

test("filters whole chains using final outcome and latest completion independently", () => {
  const old = event("old", { requestId: "r", attemptIndex: 0, completedAt: at(5), requestedModel: "alias", status: 502 })
  const latest = event("a", { requestId: "r", attemptIndex: 1, status: 503, requestFinal: false })
  const final = event("b", { requestId: "r", attemptIndex: 2 })
  const input = [final, event("other", { requestId: "r", gatewayKeyId: "other" }), old, latest]
  const filtered = { ...query, model: "alias", key: "key" }
  expect(requestLogLatest([final, latest, old])).toBe(latest)
  expect(selectRequestLogGroups(input, { ...filtered, status: "recovered" })).toEqual([old, latest, final])
  expect(selectRequestLogGroups(input, { ...filtered, status: "failed" })).toEqual([])
  expect(selectRequestLogGroups(input.slice(1), { ...filtered, status: "incomplete" })).toEqual([old, latest])
  expect(selectRequestLogGroups(input, { ...filtered, after: { at: at(20), id: "a" } })).toEqual([])
})
