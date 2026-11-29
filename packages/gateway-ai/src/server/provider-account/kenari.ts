import type { ProviderAccount, ProviderAccountSection, ProviderAccountSectionError, ProviderAccountSectionErrorCode, ProviderAccountSectionStatus } from "../../contracts/provider-account"

/**
 * Kenari adapter: maps the fixed `https://kenari.id/v1` account endpoints
 * onto the neutral ProviderAccount model. All amounts arrive in micro-Rupiah
 * (quota windows in whole Rupiah) and are formatted as IDR strings here.
 */

const KENARI_BASE = "https://kenari.id/v1"
const REQUEST_TIMEOUT_MS = 8_000
const MICRO = 1_000_000

type KenariFetch = typeof fetch
let fetchOverride: KenariFetch | undefined

export function setKenariFetchForTests(fetch?: KenariFetch) {
  fetchOverride = fetch
}

type KenariCode = "restricted_key_not_allowed" | "shared_key_not_allowed" | "rate_limit_exceeded" | "internal_error"
type TransportResult =
  | { ok: true; json: unknown; contentType?: string }
  | { ok: false; status: number; code?: KenariCode }

export interface KenariAccountResult {
  account: ProviderAccount
  sections: Record<"balance" | "quota" | "usage", ProviderAccountSectionStatus>
  sectionErrors: ProviderAccountSectionError[]
  partial: boolean
}

export class KenariError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

/** Returned on 403 shared/restricted keys, which the endpoint names in its code. */
export class KenariKeyNotAllowedError extends Error {}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function numberValue(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : undefined
}

const countFormatter = new Intl.NumberFormat("en-US")
const microFormatter = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const compactFormatter = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 })

function formatRp(value: number, fractional: boolean): string {
  const sign = value < 0 ? "-" : ""
  return `${sign}Rp ${fractional ? microFormatter.format(Math.abs(value)) : countFormatter.format(Math.abs(value))}`
}

/** Format micro-Rupiah without claiming precision the caller may not have. */
function formatMicro(micros: number): string {
  const rupiah = micros / MICRO
  return formatRp(rupiah, !Number.isInteger(rupiah))
}

function formatWholeRp(rp: number): string {
  return formatRp(rp, false)
}

async function getJson(path: string, secret: string): Promise<TransportResult> {
  const url = new URL(new URL(path, `${KENARI_BASE}/`).toString())
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  let response: Response
  try {
    response = await (fetchOverride || globalThis.fetch)(url, {
      headers: { authorization: `Bearer ${secret}`, accept: "application/json" },
      redirect: "error",
      signal: timeout,
      cache: "no-store",
    })
  } catch {
    return { ok: false, status: 0, code: "internal_error" }
  }
  if (!response.ok) {
    const allowed = new Set(["restricted_key_not_allowed", "shared_key_not_allowed", "rate_limit_exceeded", "internal_error"])
    let normalized: KenariCode | undefined
    const json = await response.json().catch(() => undefined)
    const record = objectValue(json)
    const error = objectValue(record?.error)
    if (typeof error?.code === "string" && allowed.has(error.code)) {
      normalized = error.code as KenariCode
    }
    return { ok: false, status: response.status, ...(normalized ? { code: normalized } : {}) }
  }
  const contentType = response.headers.get("content-type") ?? undefined
  const json = await response.json().catch(() => undefined)
  return { ok: true, json, contentType }
}

function emptyError(status: number): KenariError {
  if (status === 401) return new KenariError("This key was rejected by Kenari. Check the key value.", 401)
  if (status === 429) return new KenariError("Kenari is rate-limiting account reads. Try again shortly.", 429)
  if (status === 0) return new KenariError("Kenari timed out or could not be reached.", 0)
  return new KenariError("Kenari returned an unexpected error.", status)
}

function sectionError(section: ProviderAccountSection, status: number, code: ProviderAccountSectionErrorCode | undefined, message: string): ProviderAccountSectionError {
  return { section, status, ...(code ? { code } : {}), message }
}

function malformedError(section: ProviderAccountSection): ProviderAccountSectionError {
  return sectionError(section, 200, "malformed_response", "Kenari returned a malformed response.")
}

function parseQuotaResult(result: Extract<TransportResult, { ok: true }>, secret: string): { parsed?: Pick<ProviderAccount, "plan" | "windows" | "currency">; malformed?: boolean } {
  if (result.contentType && /text\/html/i.test(result.contentType)) return { malformed: true }
  const record = objectValue(result.json)
  if (!record) return { malformed: true }
  if (!("plan" in record) || !("coupon" in record) || !("alert_pct" in record)) return { malformed: true }
  if (record.plan !== null) {
    const plan = objectValue(record.plan)
    if (!plan) return { malformed: true }
    if (plan.name === undefined || typeof plan.name !== "string" || !plan.name) return { malformed: true }
    if (plan.windows !== undefined) {
      const windows = objectValue(plan.windows)
      if (!windows) return { malformed: true }
      for (const [windowKey, windowValue] of Object.entries(windows)) {
        // Only documented windows are read; unknown keys are ignored instead of
        // becoming labels or resolving inherited object properties.
        if (!WINDOW_LABELS.has(windowKey)) continue
        const window = objectValue(windowValue)
        if (!window) return { malformed: true }
        const used = numberValue(window.used_rp)
        const budget = numberValue(window.budget_rp)
        if (used === undefined || budget === undefined || !Number.isInteger(used) || !Number.isInteger(budget) || used < 0 || budget < 0) return { malformed: true }
        if (window.used_frac !== undefined && typeof window.used_frac !== "number") return { malformed: true }
        if (window.used_frac !== undefined) {
          const frac = window.used_frac as number
          if (!Number.isFinite(frac) || frac < 0 || frac > 1) return { malformed: true }
        }
      }
    }
  }
  return { parsed: parseQuota(record, secret) }
}

function parseBalanceResult(result: Extract<TransportResult, { ok: true }>): { parsed?: Pick<ProviderAccount, "available" | "balance" | "reserved" | "currency">; malformed?: boolean } {
  if (result.contentType && /text\/html/i.test(result.contentType)) return { malformed: true }
  const record = objectValue(result.json)
  if (!record) return { malformed: true }
  if (record.object !== "account.balance") return { malformed: true }
  if (numberValue(record.balance_micro_idr) === undefined && numberValue(record.available_micro_idr) === undefined && numberValue(record.reserved_micro_idr) === undefined) return { malformed: true }
  if (record.currency !== undefined && record.currency !== "IDR") return { malformed: true }
  return { parsed: parseBalance(record) }
}

function validUsageWindow(json: unknown): { start: string; end: string } | undefined {
  const record = objectValue(json)
  const start = numberValue(record?.start)
  const end = numberValue(record?.end)
  if (start === undefined || end === undefined || start < 0 || end < start) return undefined
  const startDate = Math.floor(start * 1000)
  const endDate = Math.floor(end * 1000)
  const parsedStart = new Date(startDate)
  const parsedEnd = new Date(endDate)
  if (Number.isNaN(parsedStart.getTime()) || Number.isNaN(parsedEnd.getTime())) return undefined
  return { start: parsedStart.toISOString(), end: parsedEnd.toISOString() }
}

function parseUsageResult(result: Extract<TransportResult, { ok: true }>, secret: string): { parsed?: Pick<ProviderAccount, "requests" | "inputTokens" | "outputTokens" | "charge" | "catalogValue" | "models" | "usageWindow" | "usageScope">; malformed?: boolean } {
  if (result.contentType && /text\/html/i.test(result.contentType)) return { malformed: true }
  const record = objectValue(result.json)
  if (!record) return { malformed: true }
  if (record.object !== "usage.summary") return { malformed: true }
  if (!Array.isArray(record.data)) return { malformed: true }
  const total = objectValue(record.total)
  if (!total) return { malformed: true }
  const presentTotalFields = ["requests", "prompt_tokens", "completion_tokens", "cost_micro_idr", "catalog_micro_idr"]
    .filter((field) => total[field] !== undefined)
  if (!presentTotalFields.length) return { malformed: true }
  if (presentTotalFields.some((field) => numberValue(total[field]) === undefined)) return { malformed: true }
  if (!validUsageWindow(record)) return { malformed: true }
  return { parsed: parseUsage(record, secret) }
}

const WINDOW_LABELS = new Map([
  ["five_hour", "5 hours"],
  ["week", "Weekly"],
  ["month", "Monthly"],
])

function validReset(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined
}

/** Upstream display text is omitted rather than redacted when it contains the selected key. */
function displayText(value: unknown, secret: string): string | undefined {
  return typeof value === "string" && value && !(secret && value.includes(secret)) ? value : undefined
}

function parseQuota(json: unknown, secret: string): Pick<ProviderAccount, "plan" | "windows" | "currency"> {
  const record = objectValue(json)
  const plan = objectValue(record?.plan)
  if (!plan) return {}
  const name = displayText(plan.name, secret)
  const windowsRecord = objectValue(plan.windows)
  const windows: NonNullable<ProviderAccount["windows"]> = []
  for (const [key, value] of Object.entries(windowsRecord ?? {})) {
    const label = WINDOW_LABELS.get(key)
    if (!label) continue
    const window = objectValue(value)
    if (!window) continue
    const used = numberValue(window.used_rp)
    const budget = numberValue(window.budget_rp)
    const frac = numberValue(window.used_frac)
    if (used === undefined || budget === undefined) continue
    const percent = frac !== undefined ? Math.round(Math.min(1, Math.max(0, frac)) * 100) : Math.round((used / Math.max(1, budget)) * 100)
    windows.push({
      label,
      used: formatWholeRp(used),
      limit: formatWholeRp(budget),
      percent: Math.min(100, Math.max(0, percent)),
      ...(validReset(window.resets_at) ? { resets: validReset(window.resets_at) } : {}),
    })
  }
  windows.sort((a, b) => a.label.localeCompare(b.label))
  return {
    ...(name ? { plan: name } : {}),
    ...(windows.length ? { windows } : {}),
    currency: "IDR",
  }
}

function parseBalance(json: unknown): Pick<ProviderAccount, "available" | "balance" | "reserved" | "currency"> {
  const record = objectValue(json)
  const available = numberValue(record?.available_micro_idr)
  const balance = numberValue(record?.balance_micro_idr)
  const reserved = numberValue(record?.reserved_micro_idr)
  return {
    ...(available !== undefined ? { available: formatMicro(available) } : {}),
    ...(balance !== undefined ? { balance: formatMicro(balance) } : {}),
    ...(reserved !== undefined ? { reserved: formatMicro(reserved) } : {}),
    currency: typeof record?.currency === "string" ? record.currency : "IDR",
  }
}

function parseUsage(json: unknown, secret: string): Pick<ProviderAccount, "requests" | "inputTokens" | "outputTokens" | "charge" | "catalogValue" | "models" | "usageWindow" | "usageScope"> {
  const record = objectValue(json)
  const total = objectValue(record?.total)
  const rows = Array.isArray(record?.data) ? record.data.map(objectValue).filter((row): row is Record<string, unknown> => !!row) : []
  const usageWindow = validUsageWindow(json)
  const requests = numberValue(total?.requests)
  const input = numberValue(total?.prompt_tokens)
  const output = numberValue(total?.completion_tokens)
  const charge = numberValue(total?.cost_micro_idr)
  const catalog = numberValue(total?.catalog_micro_idr)
  const byModel = new Map<string, number>()
  for (const row of rows) {
    const model = displayText(row.model, secret)
    const count = numberValue(row.requests)
    if (!model || count === undefined) continue
    byModel.set(model, (byModel.get(model) ?? 0) + count)
  }
  const totalRequests = requests ?? [...byModel.values()].reduce((sum, value) => sum + value, 0)
  const models = [...byModel.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, count]) => ({
      name,
      requests: countFormatter.format(count),
      share: totalRequests > 0 ? Math.round((count / totalRequests) * 100) : 0,
    }))
  return {
    ...(requests !== undefined ? { requests: countFormatter.format(requests) } : {}),
    ...(input !== undefined ? { inputTokens: compactFormatter.format(input) } : {}),
    ...(output !== undefined ? { outputTokens: compactFormatter.format(output) } : {}),
    ...(charge !== undefined ? { charge: formatMicro(charge) } : {}),
    ...(catalog !== undefined ? { catalogValue: formatMicro(catalog) } : {}),
    ...(models.length ? { models } : {}),
    ...(usageWindow ? { usageWindow } : {}),
  }
}

/**
 * Read the account overview for exactly this key. Balance and quota require
 * an unrestricted key; when they refuse, usage is still read so restricted
 * keys show their own usage instead of failing the whole page. A failed
 * section never becomes a failure of the others: successfully parsed
 * sections stay visible, failed sections are named in sectionErrors.
 */
export function startKenariAccount(secret: string): Promise<KenariAccountResult> {
  const requests = [
    getJson("account/balance", secret),
    getJson("account/quota", secret),
    getJson("usage?range=30d", secret),
  ]
  return completeKenariAccount(requests, secret)
}

export async function fetchKenariAccount(secret: string): Promise<KenariAccountResult> {
  return startKenariAccount(secret)
}

async function completeKenariAccount(requests: Promise<TransportResult>[], secret: string): Promise<KenariAccountResult> {
  const [balance, quota, usage] = await Promise.all(requests)
  const sectionErrors: ProviderAccountSectionError[] = []
  const account: ProviderAccount = {}
  const balanceParsed = balance.ok ? parseBalanceResult(balance) : undefined
  const quotaParsed = quota.ok ? parseQuotaResult(quota, secret) : undefined
  const usageParsed = usage.ok ? parseUsageResult(usage, secret) : undefined
  const sections: Record<"balance" | "quota" | "usage", ProviderAccountSectionStatus> = {
    balance: balance.ok && balanceParsed?.parsed ? "success" : "unavailable",
    quota: quota.ok && quotaParsed?.parsed ? "success" : "unavailable",
    usage: usage.ok && usageParsed?.parsed ? "success" : "unavailable",
  }

  const balanceBlocked = !balance.ok && (balance.code === "shared_key_not_allowed" || balance.code === "restricted_key_not_allowed")
  const quotaBlocked = !quota.ok && (quota.code === "shared_key_not_allowed" || quota.code === "restricted_key_not_allowed")
  const usageBlocked = !usage.ok && (usage.code === "shared_key_not_allowed" || usage.code === "restricted_key_not_allowed")

  if (balance.ok && balanceParsed?.malformed) sectionErrors.push(malformedError("balance"))
  if (quota.ok && quotaParsed?.malformed) sectionErrors.push(malformedError("quota"))
  if (usage.ok && usageParsed?.malformed) sectionErrors.push(malformedError("usage"))
  if (!balance.ok && !balanceParsed?.malformed) {
    sectionErrors.push(sectionError("balance", balance.status, balance.code, balanceBlocked ? "This key cannot read balance data. An unrestricted key from the account is required." : emptyError(balance.status).message))
  }
  if (!quota.ok && !quotaParsed?.malformed) {
    sectionErrors.push(sectionError("quota", quota.status, quota.code, quotaBlocked ? "This key cannot read quota data. An unrestricted key from the account is required." : emptyError(quota.status).message))
  }
  if (!usage.ok && !usageParsed?.malformed) {
    sectionErrors.push(sectionError("usage", usage.status, usage.code, usageBlocked ? "This key cannot read usage data." : emptyError(usage.status).message))
  }

  if (balanceParsed?.parsed) Object.assign(account, balanceParsed.parsed)
  if (quotaParsed?.parsed) Object.assign(account, quotaParsed.parsed)
  if (usageParsed?.parsed) Object.assign(account, usageParsed.parsed)

  if (balanceBlocked || quotaBlocked) {
    account.plan = account.plan ?? "Restricted key"
  }
  if (usageParsed?.parsed) {
    account.usageScope = "visible-to-key"
  }

  const anyValid = sections.balance === "success" || sections.quota === "success" || sections.usage === "success"
  if (!anyValid) {
    const unavailableSections = sectionErrors.filter((error) => error.section === "balance" || error.section === "quota" || error.section === "usage")
    const rateLimited = unavailableSections.find((error) => error.status === 429 || error.code === "rate_limit_exceeded")
    if (rateLimited) {
      throw new KenariError(rateLimited.message, 429)
    }
    const usageFailure = unavailableSections.find((error) => error.section === "usage")
    if (usageFailure) {
      throw new KenariError(usageFailure.message, usageFailure.status)
    }
    if (unavailableSections.some((error) => error.code === "restricted_key_not_allowed" || error.code === "shared_key_not_allowed")) {
      throw new KenariKeyNotAllowedError("restricted")
    }
    const outcomes: TransportResult[] = [balance, quota, usage]
    const firstFailed = outcomes.find((result) => !result.ok)
    const status = firstFailed && !firstFailed.ok ? firstFailed.status : 500
    throw emptyError(status)
  }
  if (!usage.ok && (balanceBlocked || quotaBlocked) && !balance.ok && !quota.ok) {
    throw new KenariKeyNotAllowedError("restricted")
  }

  return { account, sections, sectionErrors, partial: sectionErrors.length > 0 }
}
