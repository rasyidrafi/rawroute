import { localCacheGet, localCacheSet } from "@rawroute/platform/server/local-cache"
import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import type { CodexSubscription } from "../../contracts/codex"
import type { ProviderApiKey } from "../../contracts/domain"
import { fetchCodexAccount } from "./upstream"

function timestamp(value: unknown) {
  const date = typeof value === "number" ? new Date(value < 1e12 ? value * 1000 : value)
    : typeof value === "string" && /^\d{4}-\d\d-\d\d/.test(value) ? new Date(value) : undefined
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

// A failed renewal can advance active_until by a month while payment is outstanding.
function monthlyDue(end: string, start: string | undefined, now: number) {
  if (Date.parse(end) <= now) return end
  const date = new Date(end)
  const day = date.getUTCDate()
  date.setUTCDate(0)
  date.setUTCDate(Math.min(day, date.getUTCDate()))
  if (date.getTime() > now || (start && date.getTime() <= Date.parse(start))) return undefined
  return date.toISOString()
}

export function parseSubscription(payload: unknown, now = Date.now()): CodexSubscription | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return
  const data = payload as Record<string, unknown>
  const periodEnd = timestamp(data.active_until)
  const graceEnd = timestamp(data.grace_period_end_timestamp)
  const delinquent = typeof data.is_delinquent === "boolean" ? data.is_delinquent : undefined
  const active = typeof data.is_active === "boolean" ? data.is_active : undefined
  if (!periodEnd && !graceEnd && active === undefined && delinquent === undefined && typeof data.plan_type !== "string" && typeof data.will_renew !== "boolean") return
  const result: CodexSubscription = {
    plan: typeof data.plan_type === "string" ? data.plan_type : undefined,
    active, delinquent, periodEnd, graceEnd,
    renews: typeof data.will_renew === "boolean" ? data.will_renew : undefined,
  }
  if (delinquent && !graceEnd && active !== false) {
    const reported = timestamp(data.became_delinquent_timestamp)
    result.dueAt = reported ?? (periodEnd ? monthlyDue(periodEnd, timestamp(data.active_start), now) : undefined)
    result.inferredDue = !reported && !!result.dueAt
  }
  return result
}

export async function getCodexSubscription(account: ProviderApiKey) {
  if (!account.accountId || !account.enabled) return
  const key = JSON.stringify(["codex-subscription", currentWorkspaceId(), account.id, account.accountId])
  try {
    const cached = await localCacheGet(key)
    if (cached) return JSON.parse(cached) as CodexSubscription | null
    const url = new URL("https://chatgpt.com/backend-api/subscriptions")
    url.searchParams.set("account_id", account.accountId)
    const response = await fetchCodexAccount(account, url, { redirect: "error", headers: { accept: "application/json" } }, undefined, undefined, account.accountId)
    const subscription = response.ok ? parseSubscription(await response.json()) : undefined
    await localCacheSet(key, JSON.stringify(subscription ?? null), subscription ? 300_000 : 60_000)
    return subscription
  } catch {
    // Subscription data is optional and must never hide quota or reset controls.
    return undefined
  }
}
