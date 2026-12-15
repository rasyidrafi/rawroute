import { expect, test } from "bun:test"
import { createRadarReader, parseRadar } from "../../../packages/gateway-ai/src/server/codex/reset-radar"

const forecast = {
  last_reset_at: "2026-12-12T04:00:02Z", official_signal: null,
  confidence: "medium", probabilities: { rounded_24h: 0, rounded_48h: 22 },
  reset_outlook: { scope: "global_or_new_banked", confidence: "low", probabilities: { rounded_24h: 13, rounded_48h: 25 } },
}
const observed = { kind: "banked", banked_state: "available", at: "2026-11-26T06:01:43Z" }
const feed = { banked_observations: [observed] }

test("global and combined probabilities retain their own confidence and zero values", () => {
  expect(parseRadar(forecast, feed)).toMatchObject({
    global: { confidence: "medium", next24: 0, next48: 22 },
    combined: { confidence: "low", next24: 13, next48: 25 },
    signal: "No active signal", lastBanked: "2026-11-26T06:01:43.000Z",
  })
  expect(parseRadar({ probabilities: { rounded_24h: 101, rounded_48h: null } }, {})).toBeUndefined()
})

test("new announcements remain separate from the most recent observed banked reset", () => {
  const event = { reset_kind: "banked", banked_state: "arriving", announced_at: "2026-12-14T00:00:00Z" }
  const result = parseRadar(forecast, { banked_observations: [observed, { ...observed, at: "2026-09-12" }], events: [event] })
  expect(result?.bankedNotice?.state).toBe("arriving")
  expect(result?.lastBanked).toBe("2026-11-26T06:01:43.000Z")
  expect(parseRadar(forecast, { ...feed, events: [{ ...event, announced_at: "2026-11-25" }] })?.bankedNotice).toBeUndefined()
})

test("requests coalesce, throttle errors and keep each source independently available", async () => {
  let now = 0
  let calls = 0
  const read = createRadarReader(async path => {
    calls++
    if (now === 0 || (now === 60000 && path === "forecast") || (now === 120000 && path === "feed")) throw new Error("unavailable")
    return path === "forecast" ? forecast : feed
  }, () => now)
  expect(await Promise.all([read(), read()])).toEqual([undefined, undefined])
  now = 59999
  expect(await read()).toBeUndefined()
  expect(calls).toBe(2)
  now++
  expect((await read())?.lastBanked).toBe("2026-11-26T06:01:43.000Z")
  now = 120000
  expect(await read()).toMatchObject({ stale: true, lastBanked: "2026-11-26T06:01:43.000Z", global: { next48: 22 } })
  now = 180000
  expect((await read())?.stale).toBe(false)
})
