import { decodePayload } from "@zenmux/rosetta-ai/rawroute"

export type UpstreamFailureClass = "quota" | "credential" | "model" | "cooldown" | "rate-limit" | "retryable" | "non-retryable"
export type FailureDimension = "requests" | "tokens" | "parallel" | "quota" | "billing" | "model" | "auth" | "overload" | "unknown"

const MAX_BODY_BYTES = 8_192
const MAX_HEADER_LENGTH = 8_192
const MAX_RETRY_AFTER_MS = Number.MAX_SAFE_INTEGER

const IMF_FIXDATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/
const RFC850_DATE = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/
const ASCTIME_DATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) {1,2}(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/

const TERMINAL_CODES = new Set([
  "content_policy_violation", "gateway_timeout", "provider_request_outcome_unknown",
  "invalid_request", "invalid_payload", "validation_error", "unsupported_parameter",
  "request_timeout", "upstream_timeout",
])
const TERMINAL_MESSAGE = /\b(?:(?:gateway|upstream|request) (?:timeout|timed out)|request may have been processed|invalid (?:json |model )?(?:payload|parameter)|malformed json)\b/
const EXACT_QUOTA_MESSAGES = new Set(["plan_limit_reached", "free_quota_daily"])
const QUOTA_CODES = new Set([
  ...EXACT_QUOTA_MESSAGES, "billing_error",
  "payment_required", "credit_balance_exhausted", "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded", "organization_usage_limit_exceeded", "enforced_spend_limit_reached",
  "insufficient_quota", "quota_exceeded", "usage_limit_reached", "billing_hard_limit_reached",
  "credit_balance_too_low", "billing_not_active",
])
const CREDENTIAL_CODES = new Set([
  "invalid_key", "api_key_invalid", "invalid_api_key", "authentication_error", "invalid_token",
])
const RATE_LIMIT_CODES = new Set([
  "rate_limited", "rate_limit_exceeded", "rate_limit_error", "too_many_requests", "requests_per_minute_exceeded",
  "rpm_limit_exceeded", "tpm_limit_exceeded", "tokens_per_minute_exceeded",
  // Kenari rate-limit codes (docs/rate-limits) and upstream provider throttling.
  "free_quota_rpm", "free_quota_concurrent", "pending_limit_reached", "daily_limit_reached", "upstream_error",
])
const ROUTING_COOLDOWNS = new Set(["codex_cooldown", "combo_cooldown", "combo_rate_limited"])
const MODEL_CODES = new Set([
  "model_not_found",
  "model_not_supported",
  "model_does_not_exist",
  "unsupported_model",
  "invalid_model",
  "model_mismatch",
  "context_length_exceeded",
  "model_cooldown",
])
const OVERLOAD_CODES = new Set([
  "overloaded",
  "overloaded_error",
  "server_overloaded",
  "service_unavailable",
  "temporarily_unavailable",
  "unavailable",
  "temporary_rejection",
  "temporarily_rejected",
  "upstream_unavailable",
  // Kenari provider outage codes; upstream_error also covers provider 503s.
  "upstream_error", "all_providers_failed",
])

const PERMANENT_QUOTA_MESSAGE = /\b(?:(?:you\s+)?exceeded\s+your\s+current\s+quota|credit\s+balance\s+(?:is\s+)?too\s+low|insufficient\s+quota|weekly\s+budget\s+exceeded)\b/
const QUOTA_MESSAGE = /\b(?:quota\s+(?:exceeded|exhausted|is exhausted|has been exhausted|is depleted)|plan\s+limit\s+reached|payment\s+required|billing\s+hard\s+limit\s+(?:reached|has\s+been\s+reached)|out\s+of\s+credits)\b/
const USAGE_LIMIT_MESSAGE = /(?:^|[.!?]\s)(?:your )?usage limit reached(?:[.!?]|$)/
// Per-tier daily token quotas (e.g. NaraRouter): a 429 whose message names a
// daily/token quota for the model tier/class as reached is quota, not RPM.
const DAILY_TOKEN_QUOTA_MESSAGE = /\b(?:daily|token)[^.!?]{0,60}\bquota\b[^.!?]{0,40}\b(?:reached|exhausted|exceeded|depleted|used up)\b|\bquota\b[^.!?]{0,40}\b(?:tier|class)\b[^.!?]{0,40}\b(?:reached|exhausted|exceeded)\b/
const RATE_LIMIT_MESSAGE = /\brate[-\s_]?limited\b|\brate[-\s_]?limit[-\s_]+(?:exceeded|reached)\b|\btoo many requests\b|(?:^|[^a-z0-9])per[-\s_]?min(?:ute)?\b/
const PER_MINUTE_CODE = /(?:^|_)per_min(?:ute)?(?:_|$)/
const BILLING_CODE = /^billing_/
const CREDIT_CODE = /^credit_/
const CONCURRENCY_CODE = /^(?:too_many_concurrent_requests|concurrency_limit(?:_exceeded)?|concurrent_requests?(?:_limit|_exceeded)|parallel_requests?_(?:exceeded|limit)|parallelism_limit(?:_exceeded)?)$/
const CONCURRENCY_MESSAGE = /\btoo many concurrent requests\b|\bconcurrency limit(?: exceeded| reached)?\b|\bconcurrent requests? (?:limit|exceeded|are limited)\b|\bparallel requests? (?:exceeded|limit(?: exceeded| reached)?|are limited)\b/
const TOKEN_RATE_CODE = /(?:^|_)(?:tokens?|tpm)(?:_|$)/
const TOKEN_RATE_MESSAGE = /\b(?:token|tokens|tpm)\b.{0,40}\b(?:per[-\s_]?min(?:ute)?|limit|rate|exceeded|reached)\b|\b(?:per[-\s_]?min(?:ute)?|limit|rate)\b.{0,40}\b(?:token|tokens|tpm)\b/

type FailureSignals = { codes: Set<string>; explicitCodes: Set<string>; messages: string[] }

const emptySignals = (): FailureSignals => ({ codes: new Set(), explicitCodes: new Set(), messages: [] })

function boundedText(body: Uint8Array | string): string | undefined {
  if (typeof body === "string") return body.length <= MAX_BODY_BYTES ? body : undefined
  return body.byteLength <= MAX_BODY_BYTES ? new TextDecoder().decode(body) : undefined
}

function structuredSignals(text: string): FailureSignals {
  const signals = emptySignals()
  const addMessage = (value: unknown) => {
    if (typeof value !== "string") return
    const message = value.trim().toLowerCase()
    if (message && signals.messages.length < 64) signals.messages.push(message.slice(0, 2_048))
  }
  const root = decodePayload(text)
  if (!root) {
    // Don't interpret an echoed or malformed JSON document as a plain-text rejection.
    const trimmed = text.trim()
    if (trimmed && /^[^{["]/.test(trimmed)) addMessage(trimmed)
    return signals
  }
  let nodes = 0
  const addCode = (value: unknown, explicit = false) => {
    if (typeof value !== "string") return
    const code = value.trim().toLowerCase().replace(/[\s:-]+/g, "_").replace(/^_+|_+$/g, "")
    if (!code || code.length > 128 || signals.codes.size >= 64) return
    signals.codes.add(code)
    if (explicit) signals.explicitCodes.add(code)
  }
  const visit = (value: unknown, depth: number) => {
    if (value == null || depth > 6 || ++nodes > 128) return
    if (typeof value === "string") { addMessage(value); return }
    if (typeof value !== "object") return
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 16)) visit(item, depth + 1)
      return
    }
    const record = value as Record<string, unknown>
    addCode(record.code, true)
    addCode(record.error_code, true)
    addCode(record.type)
    addMessage(record.message)
    visit(record.error, depth + 1)
    visit(record.detail, depth + 1)
    visit(record.details, depth + 1)
    const response = record.response
    if (response && typeof response === "object" && !Array.isArray(response)) {
      visit((response as Record<string, unknown>).error, depth + 1)
    }
  }
  visit(root, 0)
  return signals
}

function hasCode(signals: FailureSignals, codes: Set<string>) {
  for (const code of signals.codes) if (codes.has(code)) return true
  return false
}

function isBillingCode(code: string) {
  return BILLING_CODE.test(code) || CREDIT_CODE.test(code) || code === "payment_required"
}

function hasQuotaCode(signals: FailureSignals) {
  return hasCode(signals, QUOTA_CODES)
}

function hasGenericInvalidRequest(signals: FailureSignals) {
  const invalid = signals.codes.has("invalid_request_error")
    || signals.messages.some(message => message.includes("invalid_request_error"))
  if (!invalid) return false
  for (const code of signals.explicitCodes) {
    if (code !== "invalid_request_error" && (QUOTA_CODES.has(code) || CREDENTIAL_CODES.has(code)
      || MODEL_CODES.has(code) || RATE_LIMIT_CODES.has(code) || PER_MINUTE_CODE.test(code))) return false
  }
  return true
}

function isModelSignal(signals: FailureSignals) {
  if (hasCode(signals, MODEL_CODES)) return true
  if (signals.messages.some(message =>
    /\b(?:unsupported|unknown|invalid|no such)\s+model\b/.test(message)
    || /\bmodel\b[^.!?]{0,80}\b(?:not found|does not exist|doesn't exist|not supported|does not support|doesn't support|is unsupported|mismatch|mismatched)\b/.test(message))) return true
  const notFound = signals.codes.has("not_found_error") || signals.codes.has("not_found")
  return notFound && signals.messages.some(message => /\bmodels?\b/.test(message))
}

function isCredentialMessage(message: string) {
  return /\binvalid\s+(?:(?:api|gateway|provider)\s+){0,2}key\b/.test(message)
    || /\bapi[\s_-]*key\b[^.!?]{0,30}\b(?:invalid|not valid|expired|revoked)\b/.test(message)
}

function isPermanentQuotaMessage(message: string) {
  return EXACT_QUOTA_MESSAGES.has(message) || PERMANENT_QUOTA_MESSAGE.test(message)
}

function isQuotaMessage(message: string) {
  return QUOTA_MESSAGE.test(message) || USAGE_LIMIT_MESSAGE.test(message)
}

function isDailyTokenQuotaMessage(message: string) {
  return DAILY_TOKEN_QUOTA_MESSAGE.test(message)
}

function isRateLimitSignal(signals: FailureSignals) {
  for (const code of signals.codes) {
    if (RATE_LIMIT_CODES.has(code) || PER_MINUTE_CODE.test(code) || isConcurrencyCode(code)) return true
  }
  return signals.messages.some(message => RATE_LIMIT_MESSAGE.test(message) || isConcurrencyMessage(message))
}

function isConcurrencyCode(code: string) {
  return CONCURRENCY_CODE.test(code) || /(?:^|_)concurrent(?:_|$)/.test(code)
}

function isConcurrencyMessage(message: string) {
  return CONCURRENCY_MESSAGE.test(message)
}

function isTokenRateCode(code: string) {
  return TOKEN_RATE_CODE.test(code) && /(?:limit|rate|per_min)/.test(code)
}

function isTokenRateMessage(message: string) {
  return TOKEN_RATE_MESSAGE.test(message)
}

function isOverloadSignal(signals: FailureSignals) {
  if (hasCode(signals, OVERLOAD_CODES)) return true
  return signals.messages.some(message =>
    message === "unavailable"
    || /\b(?:overloaded|service (?:is )?unavailable|temporarily unavailable|temporarily rejected)\b/.test(message))
}

function parseHttpDate(raw: string): number | undefined {
  let canonical = raw
  if (!IMF_FIXDATE.test(raw)) {
    const rfc850 = RFC850_DATE.exec(raw)
    if (rfc850) {
      const shortYear = Number(rfc850[4])
      const year = shortYear <= 49 ? 2000 + shortYear : 1900 + shortYear
      canonical = `${rfc850[1]!.slice(0, 3)}, ${rfc850[2]} ${rfc850[3]} ${year} ${rfc850[5]}:${rfc850[6]}:${rfc850[7]} GMT`
    } else {
      const asctime = ASCTIME_DATE.exec(raw)
      if (!asctime) return undefined
      canonical = `${asctime[1]}, ${asctime[3]!.padStart(2, "0")} ${asctime[2]} ${asctime[7]} ${asctime[4]}:${asctime[5]}:${asctime[6]} GMT`
    }
  }
  const timestamp = Date.parse(canonical)
  return Number.isFinite(timestamp) && new Date(timestamp).toUTCString() === canonical
    ? timestamp
    : undefined
}

function standardRetryAfterMs(headers: Headers, now: number): number | undefined {
  const raw = headers.get("retry-after")?.trim()
  if (!raw || raw.length > MAX_HEADER_LENGTH) return undefined
  if (/^\d+$/.test(raw)) return Math.min(MAX_RETRY_AFTER_MS, Number(raw) * 1_000)
  const date = parseHttpDate(raw)
  if (date === undefined) return undefined
  const remaining = date - now
  if (Number.isNaN(remaining)) return undefined
  if (remaining <= 0) return 0
  if (remaining >= MAX_RETRY_AFTER_MS) return MAX_RETRY_AFTER_MS
  return Math.ceil(remaining)
}

/** Keep subsecond precision for scheduling when the standard header is absent or invalid. */
export function retryAfterMs(headers: Headers, now: number): number | undefined {
  const standard = standardRetryAfterMs(headers, now)
  if (standard !== undefined) return standard
  const ms = headers.get("retry-after-ms")?.trim()
  if (ms && ms.length <= MAX_HEADER_LENGTH && /^\d+$/.test(ms)) return Math.min(Number(ms), MAX_RETRY_AFTER_MS)
}

/** Internal routing cooldowns do not describe the caller's own quota window. */
export function routingUnavailable(headers = new Headers()) {
  headers.delete("retry-after")
  headers.delete("retry-after-ms")
  headers.set("content-type", "application/json")
  return Response.json({ error: { code: "upstream_unavailable", message: "Upstream routing is temporarily unavailable." } }, { status: 503, headers })
}

export function classifyUpstreamFailure(status: number, body: Uint8Array | string, headers?: Headers): UpstreamFailureClass {
  if (!Number.isFinite(status) || status < 400 || status > 599) return "non-retryable"
  if (status === 402) return "quota"
  const text = boundedText(body)
  const signals = text === undefined ? emptySignals() : structuredSignals(text)
  if (hasCode(signals, TERMINAL_CODES) || hasGenericInvalidRequest(signals)
    || signals.messages.some(message => TERMINAL_CODES.has(message) || TERMINAL_MESSAGE.test(message))) return "non-retryable"
  if (status === 429) {
    if (signals.codes.has("model_cooldown") || signals.messages.some(message => message.includes("credentials for model") && message.includes("cooling down"))) return "model"
    if (hasCode(signals, ROUTING_COOLDOWNS) || signals.messages.some(message => message.includes("cooldown is still active"))) return "cooldown"
  }
  const rateSignal = isRateLimitSignal(signals)
  if (hasQuotaCode(signals) || signals.messages.some(isPermanentQuotaMessage) || signals.messages.some(isDailyTokenQuotaMessage)
    || (!rateSignal && signals.messages.some(isQuotaMessage))) return "quota"
  if (isModelSignal(signals)) return "model"
  if (hasCode(signals, CREDENTIAL_CODES)
    || signals.messages.some(isCredentialMessage) || status === 401 || status === 403) return "credential"
  const hasHint = headers ? retryAfterMs(headers, Date.now()) !== undefined : false
  if (status === 429) return hasHint || rateSignal ? "rate-limit" : "non-retryable"
  if (status === 529) return "retryable"
  if (status === 503) return hasHint || isOverloadSignal(signals) ? "retryable" : "non-retryable"
  return "non-retryable"
}

/** Classify a failure's bounded resource dimension independently from its retry action. */
export function failureDimension(status: number, body: Uint8Array | string, headers?: Headers): FailureDimension {
  const text = boundedText(body)
  const signals = text === undefined ? emptySignals() : structuredSignals(text)
  const rateSignal = isRateLimitSignal(signals)

  if ([...signals.codes].some(isBillingCode)) return "billing"
  if (hasQuotaCode(signals) || signals.messages.some(isPermanentQuotaMessage) || signals.messages.some(isDailyTokenQuotaMessage)
    || (!rateSignal && signals.messages.some(isQuotaMessage))) return "quota"
  if (isModelSignal(signals)) return "model"
  if (hasCode(signals, CREDENTIAL_CODES) || signals.messages.some(isCredentialMessage) || status === 401 || status === 403) return "auth"
  if (status === 503 || status === 529 || isOverloadSignal(signals)) return "overload"
  if ([...signals.codes].some(isTokenRateCode) || signals.messages.some(isTokenRateMessage)) return "tokens"
  if ([...signals.codes].some(isConcurrencyCode) || signals.messages.some(isConcurrencyMessage)) return "parallel"

  const hasHint = headers ? retryAfterMs(headers, Date.now()) !== undefined : false
  if (rateSignal || (status === 429 && hasHint)) return "requests"
  return "unknown"
}
