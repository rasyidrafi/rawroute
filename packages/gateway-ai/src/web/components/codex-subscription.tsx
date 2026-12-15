import { InfoIcon } from "lucide-react"
import { Badge } from "@rawroute/ui/badge"
import { Button } from "@rawroute/ui/button"
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from "@rawroute/ui/popover"
import { formatAppDateTime, getAppTimeZone } from "@rawroute/observability/contracts/timezone"
import type { CodexSubscription } from "../../contracts/codex"

function DateRow({ label, value }: { label: string; value?: string }) {
  return <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="font-medium tabular-nums">{value ? <time dateTime={value}>{formatAppDateTime(value)}</time> : "Unknown"}</dd>
  </div>
}

function GracePeriod({ data }: { data: CodexSubscription }) {
  if (data.graceEnd) return <dl><DateRow label="Grace period end" value={data.graceEnd} /></dl>
  if (!data.dueAt) return <p className="text-muted-foreground">{data.delinquent ? "Grace period unknown. No reliable payment date is available." : "No grace period reported."}</p>
  const due = Date.parse(data.dueAt)
  return <div className="grid gap-2">
    <div className="flex items-center justify-between"><span className="font-medium">Grace period end</span><Badge variant="outline">Estimated</Badge></div>
    <dl className="grid gap-2">
      {[14, 15, 28].map(days => <DateRow key={days} label={days === 14 ? "14 days · default" : days + " days"} value={new Date(due + days * 86_400_000).toISOString()} />)}
    </dl>
    <p className="text-muted-foreground">OpenAI hasn’t reported a deadline. These scenarios don’t guarantee continued access.</p>
  </div>
}

function SubscriptionDetails({ data }: { data: CodexSubscription }) {
  const status = data.active === false ? "Ended" : data.active ? "Active" : "Unknown"
  return <>
    <div className="flex items-center justify-between gap-2">
      <PopoverTitle>Subscription</PopoverTitle>
      <Badge variant="secondary">{status}</Badge>
    </div>
    <PopoverDescription>{data.plan && <span className="capitalize">{data.plan} · </span>}{getAppTimeZone()}</PopoverDescription>
    <dl className="grid gap-2 border-y py-3">
      <DateRow label={data.active === false ? "Last period end" : "Period end"} value={data.periodEnd} />
      {data.renews !== undefined && data.active !== false && <div className="flex justify-between"><dt className="text-muted-foreground">Auto-renew</dt><dd>{data.renews ? "On" : "Off"}</dd></div>}
      {data.delinquent && <div className="flex justify-between"><dt className="text-muted-foreground">Payment</dt><dd className="font-medium text-destructive">Past due</dd></div>}
      {data.dueAt && <DateRow label={data.inferredDue ? "Est. due date" : "Past due since"} value={data.dueAt} />}
    </dl>
    <GracePeriod data={data} />
  </>
}

export function CodexSubscriptionInfo({ data, name, enabled }: { data?: CodexSubscription; name: string; enabled: boolean }) {
  return <Popover>
    <PopoverTrigger openOnHover render={<Button variant="outline" size="icon-xs" aria-label={`View subscription for ${name}`} onClick={event => event.stopPropagation()}>
      <InfoIcon className={data?.delinquent ? "text-destructive" : undefined} />
    </Button>} />
    <PopoverContent align="start" initialFocus={false} className="w-80 max-w-[calc(100vw-2rem)] whitespace-normal" onClick={event => event.stopPropagation()}>
      <div className="grid gap-3 text-xs">{data ? <SubscriptionDetails data={data} /> : <>
        <PopoverTitle>Subscription</PopoverTitle>
        <PopoverDescription>{enabled ? "Subscription dates are unavailable for this account." : "Enable this account to check subscription dates."}</PopoverDescription>
      </>}</div>
    </PopoverContent>
  </Popover>
}
