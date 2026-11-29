import type { ProviderAccountQuotaWindow } from "../../contracts/provider-account"
import type { ProviderAccountResult } from "./index"

const ENDPOINT = "https://tokenharbor.ai/api/cli/free-tier"
let fetchOverride: typeof fetch | undefined

export function setTokenHarborFetchForTests(fetch?: typeof globalThis.fetch) {
  fetchOverride = fetch
}

export class TokenHarborError extends Error {}

function isIsoTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(value)
  if (!match) return false
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , offsetHourText, offsetMinuteText] = match
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]! && Number(hourText) <= 23 && Number(minuteText) <= 59 && Number(secondText) <= 59 && Number(offsetHourText ?? 0) <= 23 && Number(offsetMinuteText ?? 0) <= 59 && Number.isFinite(Date.parse(value))
}

export async function fetchTokenHarborAccount(secret: string): Promise<ProviderAccountResult> {
  let response: Response
  try {
    response = await (fetchOverride ?? globalThis.fetch)(ENDPOINT, {
      headers: { authorization: `Bearer ${secret}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
      cache: "no-store",
    })
  } catch {
    throw new TokenHarborError("Token Harbor timed out or could not be reached.")
  }
  if (!response.ok) {
    if (response.status === 401) throw new TokenHarborError("This key was rejected by Token Harbor. Check the key value.")
    if (response.status === 403) throw new TokenHarborError("Token Harbor denied access. Verify the account email and try again.")
    throw new TokenHarborError("Token Harbor could not read the allowance. Try again shortly.")
  }
  const json: unknown = await response.json().catch(() => undefined)
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new TokenHarborError("Token Harbor returned a malformed response.")
  const data = json as Record<string, unknown>
  const percent = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100
  if (typeof data.on_plan !== "boolean" || typeof data.plan_exhausted !== "boolean" || typeof data.exhausted !== "boolean" || typeof data.models_enabled !== "boolean" || typeof data.activated !== "boolean" || !percent(data.plan_used_pct) || !percent(data.used_pct) || !(data.plan_name === null || typeof data.plan_name === "string") || !(data.reset_at === null || typeof data.reset_at === "string" && isIsoTimestamp(data.reset_at))) {
    throw new TokenHarborError("Token Harbor returned a malformed response.")
  }
  const resets = data.activated && typeof data.reset_at === "string" && !data.reset_at.includes(secret) ? data.reset_at : undefined
  const windows: ProviderAccountQuotaWindow[] = []
  if (data.on_plan) windows.push({ label: "Pass", percent: data.plan_used_pct, resets, status: data.plan_exhausted ? "exhausted" : !data.activated ? "not-started" : undefined })
  windows.push({ label: "Free models", percent: data.used_pct, resets, status: !data.models_enabled ? "disabled" : data.exhausted ? "exhausted" : !data.activated ? "not-started" : undefined })
  const plan = typeof data.plan_name === "string" && data.plan_name.trim() && !data.plan_name.includes(secret) ? data.plan_name : undefined
  return {
    account: { ...(data.on_plan && plan ? { plan } : {}), windows },
    sections: { balance: "unavailable", quota: "success", usage: "unavailable" },
    sectionErrors: [],
    partial: false,
  }
}
