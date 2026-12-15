import { Skeleton } from "@rawroute/ui/skeleton"
import { Badge } from "@rawroute/ui/badge"
import { useEffect, useState } from "react"

import { TableCell } from "@rawroute/ui/table"
import type { CodexUsageResult } from "../../contracts/codex"

export type QuotaWindow = {
  usedPercent: number
  remainingPercent: number
  resetAt?: string
}

export type AccountUsage = CodexUsageResult

export type UsageResponse = {
  accounts: Record<string, AccountUsage>
}

export function CodexPlanBadge({ accountUsage, loading }: { accountUsage?: AccountUsage; loading: boolean }) {
  if (loading && !accountUsage) return <Skeleton className="h-5 w-12" aria-label="Loading plan" />
  const plan = accountUsage?.planType
  const label = plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : "Unknown"
  return <Badge variant="secondary" title={plan ? "Plan reported by the latest available Codex usage check." : "The current plan was not reported by Codex."}>{label}{plan && accountUsage?.stale ? " · stale" : ""}</Badge>
}

function resetCountdown(value?: string) {
  if (!value) return undefined
  const remainingMs = new Date(value).getTime() - Date.now()
  if (!Number.isFinite(remainingMs)) return undefined
  if (remainingMs <= 0) return "elapsed"
  const minutes = Math.ceil(remainingMs / 60000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const remainingMinutes = minutes % 60
  if (hours < 24) return `${hours}h ${remainingMinutes}m`
  const days = Math.floor(hours / 24)
  return `${days}d ${hours % 24}h`
}

function durationLabel(seconds: number) {
  if (seconds % 86400 === 0) return `${seconds / 86400} day`
  if (seconds % 3600 === 0) return `${seconds / 3600} hour`
  if (seconds % 60 === 0) return `${seconds / 60} minute`
  return `${seconds} second`
}

export function getAvailableQuotaWindows(accountUsage?: Pick<AccountUsage, "fiveHour" | "weekly" | "displayWindows">) {
  if (accountUsage?.displayWindows?.length) return accountUsage.displayWindows.map(window => ({
    key: window.source,
    label: window.windowSeconds !== undefined ? durationLabel(window.windowSeconds) : window.source === "primary" ? "Primary" : "Secondary",
    quota: window,
  }))
  return [
    { key: "fiveHour", label: "5 hour", quota: accountUsage?.fiveHour },
    { key: "weekly", label: "Weekly", quota: accountUsage?.weekly },
  ].filter((entry): entry is { key: string; label: string; quota: QuotaWindow } => Boolean(entry.quota))
}

export function codexUsageError(accountUsage?: AccountUsage, requestError?: string) {
  if (accountUsage?.reauthRequired) return "Authentication token expired. Reauthorize this Codex account."
  return accountUsage?.error || requestError
}

function QuotaLine({ label, quota, loading }: { label: string; quota?: { remainingPercent?: number; resetAt?: string; resetEstimated?: boolean }; loading: boolean }) {
  const [, setClock] = useState(0)
  const remaining = quota?.remainingPercent !== undefined ? Math.round(quota.remainingPercent) : undefined
  const countdown = resetCountdown(quota?.resetAt)

  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 60000)
    return () => clearInterval(timer)
  }, [])

  return <div className="flex items-center justify-between gap-3 text-sm">
      <span className="text-muted-foreground">{label}</span>
      {loading ? <Skeleton className="h-4 w-10" /> : <span className="font-medium text-muted-foreground">{remaining === undefined ? "Usage unknown" : `${remaining}%`}</span>}
      {!loading && countdown && <span>{countdown === "elapsed" ? `${quota?.resetEstimated ? "Estimated reset time" : "Reset time"} elapsed` : `${quota?.resetEstimated ? "Est. " : ""}resets in ${countdown}`}</span>}
  </div>
}

export function CodexQuotaTableCell({ accountUsage, loading, error }: { accountUsage?: AccountUsage; loading: boolean; error?: string }) {
  const windows = getAvailableQuotaWindows(accountUsage)
  const message = codexUsageError(accountUsage, error)

  return <TableCell variant="muted" density="compact" className="min-w-40">
    {accountUsage?.refreshPending ? <span role="status">Refreshing quota…</span> : loading && !accountUsage ? <div className="grid gap-1.5" aria-busy="true" aria-label="Loading usage limits">{["5 hour", "Weekly"].map(label => <QuotaLine key={label} label={label} loading />)}</div> : windows.length ? <div className="grid gap-1.5">
      {windows.map(({ key, label, quota }) => <QuotaLine key={key} label={label} quota={quota} loading={false} />)}
      {accountUsage?.stale && <span className="text-xs text-muted-foreground">Usage is from an earlier check.</span>}
      {message && <span className="text-xs text-destructive">{message}</span>}
    </div> : <span className="text-sm text-muted-foreground">{message || (accountUsage ? "Usage limits not reported" : "Usage unavailable")}</span>}
  </TableCell>
}
