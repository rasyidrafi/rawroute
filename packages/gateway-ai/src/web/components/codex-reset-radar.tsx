import { ArrowUpRightIcon, RadarIcon } from "lucide-react"
import useSWR from "swr"
import { formatAppDateTime, getAppTimeZone } from "@rawroute/observability/contracts/timezone"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Badge } from "@rawroute/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@rawroute/ui/card"
import { Progress } from "@rawroute/ui/progress"
import { Skeleton } from "@rawroute/ui/skeleton"
import type { ResetForecast, ResetRadar } from "../../contracts/reset-radar"

function ResetDate({ label, at, loading }: { label: string; at?: string; loading: boolean }) {
  return <div className="grid gap-1">
    <span className="text-xs text-muted-foreground">{label}</span>
    {loading ? <Skeleton className="h-5 w-36" /> : at ? <time className="font-medium tabular-nums" dateTime={at}>{formatAppDateTime(at)}</time> : "Unavailable"}
  </div>
}

function Forecast({ label, value, loading }: { label: string; value?: ResetForecast; loading: boolean }) {
  const confidence = value?.confidence
  const confidenceLabel = confidence === "high" ? "High confidence"
    : confidence === "medium" ? "Medium confidence"
      : confidence === "low" ? "Low confidence"
        : "Confidence unknown"
  return <div className="grid gap-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">{label}</h3>
      {loading ? <Skeleton className="h-5 w-28" /> : confidence && <Badge variant="outline">{confidenceLabel}</Badge>}
    </div>
    {([24, 48] as const).map(hours => {
      const probability = hours === 24 ? value?.next24 : value?.next48
      return <div key={hours} className="flex items-center gap-3 text-xs tabular-nums">
        <span className="text-muted-foreground">Next {hours}h</span>
        {loading ? <><Skeleton className="h-2 flex-1" /><Skeleton className="h-4 w-9" /></> : probability === undefined
          ? <span className="ml-auto text-muted-foreground">Unavailable</span>
          : <><div className="flex-1"><Progress value={probability} aria-label={label + " in " + hours + " hours"} /></div><span className="w-9 text-right font-medium">{probability}%</span></>}
      </div>
    })}
  </div>
}

export function RadarCard({ data, loading = true, failed = false }: { data?: ResetRadar; loading?: boolean; failed?: boolean }) {
  const stale = failed || data?.stale
  return <Card aria-busy={loading} aria-label="Codex reset radar">
    <CardHeader>
      <CardTitle variant="icon"><RadarIcon className="size-5" />Codex reset radar</CardTitle>
      <CardDescription>Community forecasts and observed resets. Check Accounts for your actual credits.</CardDescription>
    </CardHeader>
    <CardContent>
      <div className="@container grid gap-4 text-sm">
        {failed && !data ? <p role="status" className="text-muted-foreground">Reset data is unavailable. Retrying automatically.</p> : <>
          <div className="grid grid-cols-1 items-center gap-4 @sm:grid-cols-2 @2xl:grid-cols-3">
            <ResetDate label="Last global reset" at={data?.lastGlobal} loading={loading} />
            <ResetDate label="Last banked reset observed" at={data?.lastBanked} loading={loading} />
            <div role="status" className="flex flex-wrap gap-2 @2xl:justify-end">
              {loading ? <Skeleton className="h-5 w-32" /> : <>
                {stale && <Badge variant="outline">Stale data</Badge>}
                <Badge variant="secondary">{data?.signal ?? "Signal unavailable"}</Badge>
                {data?.bankedNotice && <Badge variant="outline">Banked reset {data.bankedNotice.state}</Badge>}
              </>}
            </div>
          </div>
          <div className="grid gap-6 border-t pt-4 @2xl:grid-cols-2">
            <Forecast label="Global reset" value={data?.global} loading={loading} />
            <Forecast label="Global or new banked reset" value={data?.combined} loading={loading} />
          </div>
        </>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs text-muted-foreground">
          {loading ? <Skeleton className="h-4 w-56 max-w-full" /> : <span>{data?.updatedAt ? "Forecast updated " + formatAppDateTime(data.updatedAt) + " · " : ""}{getAppTimeZone()}</span>}
          <a href="https://codex-reset.com/" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:underline">Codex Reset<ArrowUpRightIcon className="size-3.5" /></a>
        </div>
      </div>
    </CardContent>
  </Card>
}

export function CodexResetRadar() {
  const { fetcher } = useDashboardApi()
  const { data, error } = useSWR<ResetRadar>("/api/admin/oauth-providers/reset-radar", fetcher, {
    refreshInterval: 60_000, dedupingInterval: 10_000, onErrorRetry: (_error, _key, _config, revalidate, options) => {
      setTimeout(() => void revalidate(options), 60_000)
    },
  })
  return <RadarCard data={data} loading={!data && !error} failed={!!error} />
}
