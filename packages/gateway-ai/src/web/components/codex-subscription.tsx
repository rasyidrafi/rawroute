import { useEffect, useState } from "react"
import { InfoIcon } from "lucide-react"
import { Badge } from "@rawroute/ui/badge"
import { Button } from "@rawroute/ui/button"
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from "@rawroute/ui/popover"
import { formatAppDateTime, getAppTimeZone } from "@rawroute/observability/contracts/timezone"
import type { CodexSubscription, CodexUsageResult } from "../../contracts/codex"
import { getAvailableQuotaWindows } from "./codex-quota"

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1"><dt className="text-muted-foreground">{label}</dt><dd className="font-medium tabular-nums">{value}</dd></div>
}

function DateRow({ label, value, fallback = "Unknown" }: { label: string; value?: string; fallback?: string }) {
  return <Row label={label} value={value && Number.isFinite(Date.parse(value)) ? <time dateTime={value}>{formatAppDateTime(value)}</time> : fallback} />
}

function GracePeriod({ data, free, now }: { data: CodexSubscription; free: boolean; now: number }) {
  if (free) return <dl><Row label="Grace period" value="Not applicable" /></dl>
  if (data.graceEnd) return <dl><DateRow label="Grace period end" value={data.graceEnd} /></dl>
  const hypothetical = data.delinquent === false && data.active === true && data.renews === true && data.periodEnd && Date.parse(data.periodEnd) > now
  const anchor = data.delinquent ? data.dueAt : hypothetical ? data.periodEnd : undefined
  const due = anchor ? Date.parse(anchor) : NaN
  if (!Number.isFinite(due)) return <p className="text-muted-foreground">Grace period unknown. No reliable {data.delinquent ? "payment" : "renewal"} date is available.</p>
  return <div className="grid gap-2">
    <div className="flex items-center justify-between"><span className="font-medium">Grace period end</span><Badge variant="outline">Estimated</Badge></div>
    {hypothetical && <p className="text-muted-foreground">If renewal fails at the reported period end, possible deadlines would be:</p>}
    <dl className="grid gap-2">
      {[14, 15, 28].map(days => <DateRow key={days} label={days === 14 ? "14 days · default" : days + " days"} value={new Date(due + days * 86_400_000).toISOString()} />)}
    </dl>
    <p className="text-muted-foreground">OpenAI hasn’t reported a deadline. These scenarios don’t guarantee continued access.</p>
  </div>
}

function FreeUsage({ usage }: { usage?: CodexUsageResult }) {
  const windows = getAvailableQuotaWindows(usage)
  return <>
    <dl className="grid gap-2 border-t pt-3">{windows.length ? windows.map(({ key, label, quota }) => <div key={key} className="grid gap-2"><Row label={`${label} remaining`} value={quota.remainingPercent === undefined ? "Unknown" : `${Math.round(quota.remainingPercent)}%`} /><DateRow label={`${label} ${"resetEstimated" in quota && quota.resetEstimated ? "estimated " : ""}reset`} value={quota.resetAt} /></div>) : <Row label="Usage" value="Unknown" />}</dl>
    {usage?.stale && <p className="text-muted-foreground">Usage is from an earlier check.</p>}
  </>
}

function PaymentRows({ data, free }: { data: CodexSubscription; free: boolean }) {
  return <>
    <Row label="Auto-renew" value={free ? "Not applicable" : data.renews === undefined ? "Unknown" : data.renews ? "On" : "Off"} />
    <Row label="Payment" value={free ? "Not applicable" : data.delinquent === undefined ? "Unknown" : data.delinquent ? <span className="text-destructive">Past due</span> : "No past due reported"} />
  </>
}

function BillingRows({ data, plan, free }: { data: CodexSubscription; plan?: string; free: boolean }) {
  return <dl className="grid gap-2 border-y py-3">
      <Row label="Plan" value={plan ? <span className="capitalize">{plan}</span> : "Unknown"} />
      <DateRow label={data.active === false ? "Last period end" : "Period end"} value={free ? undefined : data.periodEnd} fallback={free ? "Not applicable" : "Unknown"} />
      <PaymentRows data={data} free={free} />
      <DateRow label={data.inferredDue ? "Est. due date" : "Due date"} value={free ? undefined : data.dueAt} fallback={free ? "Not applicable" : "Unknown"} />
    </dl>
}

export function SubscriptionDetails({ data, usage, now }: { data?: CodexSubscription; usage?: CodexUsageResult; now?: number }) {
  const [clock, setClock] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  const subscription = data ?? {}
  const plan = subscription.plan || usage?.planType
  const free = plan?.toLowerCase() === "free"
  const status = subscription.active === false ? "Ended" : subscription.active ? "Active" : "Unknown"
  return <>
    <div className="flex items-center justify-between gap-2"><PopoverTitle>Subscription</PopoverTitle><Badge variant="secondary">{status}</Badge></div>
    <PopoverDescription>{getAppTimeZone()}</PopoverDescription>
    <BillingRows data={subscription} plan={plan} free={!!free} />
    <GracePeriod data={subscription} free={!!free} now={now ?? clock} />
    {free && <FreeUsage usage={usage} />}
  </>
}

export function CodexSubscriptionInfo({ data, usage, name, enabled }: { data?: CodexSubscription; usage?: CodexUsageResult; name: string; enabled: boolean }) {
  return <Popover>
    <PopoverTrigger openOnHover render={<Button variant="outline" size="icon-xs" aria-label={`View subscription for ${name}`} onClick={event => event.stopPropagation()}>
      <InfoIcon className={data?.delinquent ? "text-destructive" : undefined} />
    </Button>} />
    <PopoverContent align="start" initialFocus={false} className="w-80 max-w-[calc(100vw-2rem)] whitespace-normal" onClick={event => event.stopPropagation()}>
      <div className="grid gap-3 text-xs">{data || usage?.planType ? <SubscriptionDetails data={data} usage={usage} /> : <>
        <PopoverTitle>Subscription</PopoverTitle>
        <PopoverDescription>{enabled ? "Subscription dates are unavailable for this account." : "Enable this account to check subscription dates."}</PopoverDescription>
      </>}</div>
    </PopoverContent>
  </Popover>
}
