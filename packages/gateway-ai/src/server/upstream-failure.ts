import { decodePayload } from "@zenmux/rosetta-ai/rawroute"

type UpstreamFailureDetails = { errorCode?: string; retrySeconds?: number }
export type BodyTiming = { delayMs: number; kind: "instruction" | "reset" }

const MAX_TIMING_MS = 366 * 24 * 60 * 60 * 1_000
const MAX_TIMING_SECONDS = MAX_TIMING_MS / 1_000
const DECIMAL = /^(?:0|[1-9]\d*)(?:\.(\d+))?$/
const INTEGER = /^(?:0|[1-9]\d*)$/
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function ownValue(source: Record<string, unknown> | undefined, key: string): unknown {
  return source && Object.prototype.hasOwnProperty.call(source, key) ? source[key] : undefined
}

function decimal(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined
  if (typeof value !== "string" || value.length > 64 || !DECIMAL.test(value)) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function durationMs(value: string): number | undefined {
  if (value.length > 64) return undefined
  const milliseconds = /^(0|[1-9]\d*)(?:\.(\d+))?ms$/.exec(value)
  if (milliseconds) {
    const amount = Number(milliseconds[1] + (milliseconds[2] ? `.${milliseconds[2]}` : ""))
    return Number.isFinite(amount) && amount <= MAX_TIMING_MS ? Math.ceil(amount) : undefined
  }
  const seconds = /^(0|[1-9]\d*)(?:\.(\d+))?s$/.exec(value)
  if (seconds) {
    const amount = Number(seconds[1] + (seconds[2] ? `.${seconds[2]}` : ""))
    if (!Number.isFinite(amount) || amount > MAX_TIMING_SECONDS) return undefined
    const delay = Math.ceil(amount * 1_000)
    return delay <= MAX_TIMING_MS ? delay : undefined
  }
  const compound = /^(?:(0|[1-9]\d*)(?:\.(\d+))?m)?(?:(0|[1-9]\d*)(?:\.(\d+))?s)?$/.exec(value)
  if (!compound || (!compound[1] && !compound[3])) return undefined
  const minutes = compound[1] ? Number(compound[1] + (compound[2] ? `.${compound[2]}` : "")) : 0
  const remainingSeconds = compound[3] ? Number(compound[3] + (compound[4] ? `.${compound[4]}` : "")) : 0
  if (!Number.isFinite(minutes) || !Number.isFinite(remainingSeconds)) return undefined
  const delay = Math.ceil((minutes * 60 + remainingSeconds) * 1_000)
  return delay <= MAX_TIMING_MS ? delay : undefined
}

function delayMs(value: unknown, unit: "seconds" | "milliseconds"): number | undefined {
  if (typeof value === "string") {
    const parsedDuration = durationMs(value)
    if (parsedDuration !== undefined) return parsedDuration
  }
  const amount = decimal(value)
  if (amount === undefined) return undefined
  if (unit === "seconds") {
    if (amount > MAX_TIMING_SECONDS) return undefined
    const delay = Math.ceil(amount * 1_000)
    return delay <= MAX_TIMING_MS ? delay : undefined
  }
  if (amount > MAX_TIMING_MS) return undefined
  return Math.ceil(amount)
}

function epochValue(value: unknown): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 1_000_000_000) return undefined
    if (value >= 1_000_000_000_000) return value
    return value * 1_000
  }
  if (typeof value !== "string" || value.length > 64) return undefined
  if (DECIMAL.test(value)) {
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed < 1_000_000_000) return undefined
    if (parsed >= 1_000_000_000_000) return parsed
    return parsed * 1_000
  }
  const match = RFC3339.exec(value)
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return undefined
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (day < 1 || day > monthDays[month - 1]!) return undefined

  let offsetMinutes = 0
  const zone = match[8]!
  if (zone !== "Z") {
    const offsetHour = Number(zone.slice(1, 3))
    const offsetMinute = Number(zone.slice(4, 6))
    if (offsetHour > 23 || offsetMinute > 59) return undefined
    offsetMinutes = (offsetHour * 60 + offsetMinute) * (zone[0] === "+" ? 1 : -1)
  }
  const local = new Date(0)
  local.setUTCFullYear(year, month - 1, day)
  local.setUTCHours(hour, minute, second, 0)
  const fractionalMs = match[7] ? Number(`0.${match[7]}`) * 1_000 : 0
  return local.getTime() + fractionalMs - offsetMinutes * 60_000
}

function resetDelay(value: unknown, now: number): number | undefined {
  if (!Number.isFinite(now)) return undefined
  const epoch = epochValue(value)
  if (epoch === undefined) return undefined
  const remaining = Math.max(0, epoch - now)
  if (!Number.isFinite(remaining) || remaining > MAX_TIMING_MS) return undefined
  return Math.ceil(remaining)
}

function retryInfoDelay(value: unknown): number | undefined {
  if (typeof value === "string") return durationMs(value)
  const source = record(value)
  if (!source) return undefined
  const secondsValue = ownValue(source, "seconds")
  const nanosValue = ownValue(source, "nanos")
  const seconds = typeof secondsValue === "number"
    ? (Number.isSafeInteger(secondsValue) && secondsValue >= 0 ? secondsValue : undefined)
    : (typeof secondsValue === "string" && secondsValue.length <= 16 && INTEGER.test(secondsValue) ? Number(secondsValue) : undefined)
  const nanos = typeof nanosValue === "number"
    ? (Number.isSafeInteger(nanosValue) && nanosValue >= 0 ? nanosValue : undefined)
    : (typeof nanosValue === "string" && nanosValue.length <= 16 && INTEGER.test(nanosValue) ? Number(nanosValue) : undefined)
  if (seconds === undefined || nanos === undefined || nanos >= 1_000_000_000 || seconds > MAX_TIMING_SECONDS) return undefined
  const delay = Math.ceil(seconds * 1_000 + nanos / 1_000_000)
  return delay <= MAX_TIMING_MS ? delay : undefined
}

function retryInfoCandidates(error: Record<string, unknown> | undefined): unknown[] {
  const result: unknown[] = []
  for (const key of ["details", "detail"]) {
    const value = ownValue(error, key)
    const entries = Array.isArray(value) ? value.slice(0, 16) : [value]
    for (const entry of entries) {
      const detail = record(entry)
      const type = ownValue(detail, "@type")
      if (typeof type === "string" && type.includes("RetryInfo")) result.push(ownValue(detail, "retryDelay"))
    }
  }
  return result
}

function fieldCandidates(payload: Record<string, unknown> | undefined, error: Record<string, unknown> | undefined, fields: string[]) {
  const result: unknown[] = []
  for (const field of fields) {
    result.push(ownValue(error, field), ownValue(payload, field))
  }
  return result
}

function firstDelay(candidates: unknown[], unit: "seconds" | "milliseconds"): number | undefined {
  for (const candidate of candidates) {
    const delay = delayMs(candidate, unit)
    if (delay !== undefined) return delay
  }
  return undefined
}

function instructionDelay(payload: Record<string, unknown> | undefined, error: Record<string, unknown> | undefined, now: number) {
  const seconds = fieldCandidates(payload, error, ["retry_after", "retryAfter", "retry_in_seconds"])
  const secondsDelay = firstDelay(seconds, "seconds")
  if (secondsDelay !== undefined) return secondsDelay
  const millisecondsDelay = firstDelay(fieldCandidates(payload, error, ["retry_after_ms"]), "milliseconds")
  if (millisecondsDelay !== undefined) return millisecondsDelay
  for (const candidate of fieldCandidates(payload, error, ["retry_at", "retryAt"])) {
    const delay = resetDelay(candidate, now)
    if (delay !== undefined) return delay
  }
  for (const candidate of retryInfoCandidates(error)) {
    const delay = retryInfoDelay(candidate)
    if (delay !== undefined) return delay
  }
}

function resetTiming(payload: Record<string, unknown> | undefined, error: Record<string, unknown> | undefined, now: number) {
  for (const candidate of fieldCandidates(payload, error, ["resets_at", "reset_at", "resetAt"])) {
    const delay = resetDelay(candidate, now)
    if (delay !== undefined) return delay
  }
  return firstDelay(fieldCandidates(payload, error, ["resets_in_seconds", "reset_after_seconds"]), "seconds")
}

/** Return the first valid bounded instruction, otherwise the first valid bounded reset. */
export function bodyTiming(payload: Record<string, unknown> | undefined, now = Date.now()): BodyTiming | undefined {
  const error = record(ownValue(payload, "error"))
  const instruction = instructionDelay(payload, error, now)
  if (instruction !== undefined) return { delayMs: instruction, kind: "instruction" }
  const reset = resetTiming(payload, error, now)
  if (reset !== undefined) return { delayMs: reset, kind: "reset" }
}

/** Keep fractional precision while preserving the legacy earlier-of-retry-and-reset result. */
export function bodyRetryAfterMs(payload: Record<string, unknown> | undefined, now = Date.now()) {
  const timing = bodyTiming(payload, now)
  if (!timing) return undefined

  const error = record(ownValue(payload, "error"))
  const resetEpoch = epochValue(ownValue(error, "resets_at"))
  let legacyReset: number | undefined
  if (resetEpoch !== undefined && Number.isFinite(now) && resetEpoch > now) {
    const delay = resetEpoch - now
    if (delay <= MAX_TIMING_MS) legacyReset = Math.ceil(delay)
  } else {
    legacyReset = delayMs(ownValue(error, "resets_in_seconds"), "seconds")
  }
  const legacyRetry = delayMs(ownValue(error, "retry_after"), "seconds")
    ?? delayMs(ownValue(payload, "retry_after"), "seconds")
  const legacyCandidates = [legacyReset, legacyRetry].filter((value): value is number => value !== undefined)
  return legacyCandidates.length ? Math.min(...legacyCandidates) : timing.delayMs
}

/** Read safe error codes and strict retry hints from a decoded provider payload. */
export function upstreamFailureDetails(payload: Record<string, unknown> | undefined, now = Date.now()): UpstreamFailureDetails {
  const result: UpstreamFailureDetails = {}
  const error = record(ownValue(payload, "error"))
  const code = ownValue(error, "code") || ownValue(error, "type")
  if (typeof code === "string" && /^[a-zA-Z0-9_:-]{1,80}$/.test(code) && !/sk-/i.test(code)) result.errorCode = code
  const delay = bodyRetryAfterMs(payload, now)
  if (delay !== undefined) result.retrySeconds = Math.ceil(delay / 1_000)
  return result
}

/** Keep explicit client retry instructions consistent without changing reported quota reset times. */
export function limitBodyRetryAfter(payload: Record<string, unknown>, seconds: number) {
  let changed = false
  for (const source of [payload, record(ownValue(payload, "error"))]) {
    if (!source) continue
    const raw = ownValue(source, "retry_after")
    const current = delayMs(raw, "seconds")
    if (current === undefined || current <= seconds * 1_000) continue
    source.retry_after = typeof raw === "string" ? String(seconds) : seconds
    changed = true
  }
  return changed
}

/** Read a bounded JSON error without logging provider messages or request content. */
export async function upstreamFailure(response: Response) {
  const result: UpstreamFailureDetails = {}
  const reader = response.clone().body?.getReader()
  if (!reader) return result
  const decoder = new TextDecoder()
  let text = ""
  const deadline = Date.now() + 250
  try {
    while (text.length < 8192) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const chunk = await Promise.race([reader.read(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), Math.max(1, deadline - Date.now()))
      })]).finally(() => clearTimeout(timer))
      if (chunk.done) break
      text += decoder.decode(chunk.value, { stream: true })
    }
    if (text.length >= 8192) return result
    return upstreamFailureDetails(decodePayload(text))
  } catch {
    // An opaque or streaming error must not prevent fallback.
  } finally {
    void reader.cancel().catch(() => undefined)
  }
  return result
}
