import type { ResetForecast, ResetRadar } from "../../contracts/reset-radar"
import { boundedBody } from "../realtime-body"

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function instant(value: unknown) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined
}

function percent(value: unknown) {
  return typeof value === "number" && value >= 0 && value <= 100 ? Math.round(value) : undefined
}

function forecast(data: Record<string, unknown>): ResetForecast | undefined {
  const probabilities = record(data.probabilities)
  const next24 = percent(probabilities.rounded_24h)
  const next48 = percent(probabilities.rounded_48h)
  if (next24 === undefined && next48 === undefined) return
  const confidence = data.confidence
  return { next24, next48, confidence: confidence === "low" || confidence === "medium" || confidence === "high" ? confidence : undefined }
}

export function parseRadar(input: unknown, feedInput: unknown, previous?: ResetRadar): ResetRadar | undefined {
  const data = record(input)
  const outlook = record(data.reset_outlook)
  const feed = record(feedInput)
  const global = forecast(data)
  const combined = outlook.scope === "global_or_new_banked" ? forecast(outlook) : undefined
  const lastGlobal = instant(data.last_reset_at)
  const missingForecast = !global && !combined && !lastGlobal
  const missingFeed = !Array.isArray(feed.banked_observations)
  if (missingForecast && missingFeed && !previous) return
  const radar: ResetRadar = {
    global, combined, lastGlobal, updatedAt: instant(data.updated_at),
    stale: feed.stale === true,
  }
  const tier = data.signal_tier
  if (data.official_signal) radar.signal = "Official signal"
  else if (typeof tier === "string" && /^[a-z_-]{1,30}$/i.test(tier) && tier !== "none") radar.signal = tier.replaceAll("_", " ") + " signal"
  else if (data.teased_window || data.tease_signal) radar.signal = "Possible reset"
  else if (data.official_signal === null) radar.signal = "No active signal"

  for (const observation of Array.isArray(feed.banked_observations) ? feed.banked_observations : []) {
    const item = record(observation)
    const at = instant(item.at)
    if (item.kind === "banked" && item.banked_state === "available" && at && at > (radar.lastBanked ?? "")) radar.lastBanked = at
  }
  for (const event of Array.isArray(feed.events) ? feed.events : []) {
    const item = record(event)
    const at = instant(item.announced_at)
    const state = item.banked_state
    if (item.preview || item.reset_kind !== "banked" || !at || at <= (radar.lastBanked ?? "") || at <= (radar.bankedNotice?.at ?? "")) continue
    if (state === "announced" || state === "arriving") radar.bankedNotice = { state, at }
  }
  if (previous && missingForecast) {
    const { global, combined, updatedAt, signal, lastGlobal } = previous
    Object.assign(radar, { global, combined, updatedAt, signal, lastGlobal, stale: true })
  }
  if (previous && missingFeed) {
    radar.lastBanked = previous.lastBanked
    radar.bankedNotice = previous.bankedNotice
    radar.stale = true
  }
  return radar
}

async function readSource(path: "forecast" | "feed") {
  const response = await fetch("https://codex-reset.com/api/" + path, { redirect: "error", signal: AbortSignal.timeout(6000) })
  if (!response.ok) throw new Error("Reset source unavailable")
  const body = await boundedBody(response, 1_048_576)
  if (!body) throw new Error("Invalid reset source")
  return JSON.parse(body.toString()) as unknown
}

// Public data only. Coalesce all workspaces and throttle failures as well as successes.
export function createRadarReader(read = readSource, now = Date.now) {
  let current: Promise<ResetRadar | undefined> | undefined
  let retryAt = 0
  let previous: ResetRadar | undefined
  return function getRadar() {
    if (current && now() < retryAt) return current
    retryAt = now() + 60_000
    current = Promise.all([read("forecast").catch(() => undefined), read("feed").catch(() => undefined)])
      .then(([forecastData, feed]) => {
        const result = parseRadar(forecastData, feed, previous)
        previous = result
        return result
      }).catch(() => previous ? { ...previous, stale: true } : undefined)
    return current
  }
}

export const getResetRadar = createRadarReader()
