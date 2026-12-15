import { expect, test } from "bun:test"
import { parseSubscription } from "../../../packages/gateway-ai/src/server/codex/subscription"

const now = Date.parse("2026-12-15T00:00:00Z")
const overdue = { is_active: true, is_delinquent: true, active_start: "2026-11-07T07:43:42Z", active_until: "2027-01-07T07:43:42Z" }

test("reported grace dates win even for ended plans", () => {
  const result = parseSubscription({ ...overdue, is_active: false, grace_period_end_timestamp: "2026-11-28T09:37:37Z" }, now)
  expect(result?.graceEnd).toBe("2026-11-28T09:37:37.000Z")
  expect(result?.dueAt).toBeUndefined()
})

test("overdue monthly renewal uses the previous cycle unless delinquency is dated", () => {
  expect(parseSubscription(overdue, now)).toMatchObject({ dueAt: "2026-12-07T07:43:42.000Z", inferredDue: true })
  expect(parseSubscription({ ...overdue, became_delinquent_timestamp: "2026-12-08T00:00:00Z" }, now)).toMatchObject({ dueAt: "2026-12-08T00:00:00.000Z", inferredDue: false })
  expect(parseSubscription({ ...overdue, active_until: "2027-03-31T00:00:00Z" }, Date.parse("2027-03-05"))?.dueAt).toBe("2027-02-28T00:00:00.000Z")
})

test("healthy, inactive and undated accounts receive no speculative deadline", () => {
  for (const partial of [{ is_delinquent: false }, { is_active: false }, { active_until: "invalid" }, { active_until: "2027-10-07T00:00:00Z" }]) {
    expect(parseSubscription({ ...overdue, ...partial }, now)?.dueAt).toBeUndefined()
  }
  expect(parseSubscription({})).toBeUndefined()
})

test("a past period end is only an inferred payment date", () => {
  expect(parseSubscription({ ...overdue, active_until: "2026-12-07T07:43:42Z" }, now))
    .toMatchObject({ dueAt: "2026-12-07T07:43:42.000Z", inferredDue: true })
})

test("retains a reported plan or renewal setting without dates", () => {
  expect(parseSubscription({ plan_type: "free" })).toMatchObject({ plan: "free" })
  expect(parseSubscription({ will_renew: false })).toMatchObject({ renews: false })
})
