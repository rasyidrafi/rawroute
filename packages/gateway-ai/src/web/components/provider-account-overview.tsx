import { useEffect, useState, type CSSProperties } from "react"
import { ActivityIcon, WalletIcon } from "lucide-react"
import { Badge } from "@rawroute/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@rawroute/ui/card"
import type { ProviderAccount, ProviderAccountDetail, ProviderAccountOffer, ProviderAccountSection } from "../../contracts/provider-account"
import { formatAppDateTime } from "@rawroute/observability/contracts/timezone"
import { Alert, AlertDescription } from "@rawroute/ui/alert"
import { RefreshScrim } from "@rawroute/ui/loading-layout"

/**
 * Neutral presentation for a provider account overview. Only fields present
 * on live data are rendered; absent values stay absent.
 */
export function ProviderAccountOverview({ account, fetchedAt, provenance, sectionErrors = [], refreshing = false }: { account: ProviderAccount; fetchedAt?: string; provenance?: ProviderAccountDetail["provenance"]; sectionErrors?: ProviderAccountDetail["sectionErrors"]; refreshing?: boolean }) {
  const missingSummary = sectionErrors.some(error => error.code === "summary_unavailable")
  const sessionRejected = sectionErrors.some(error => error.code === "session_rejected")
  return <section aria-label="Account overview" className="space-y-4">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="flex items-center gap-2">
        <h2 className="text-lg font-semibold tracking-tight">Account overview</h2>
        {account.plan && <Badge variant="secondary">{account.plan}</Badge>}
      </div>
      {fetchedAt && <span className="text-xs text-muted-foreground">Fetched {formatAppDateTime(fetchedAt)}</span>}
    </div>
    <SourceDetails provenance={provenance} />
    {account.periodEndsAt && <p className="text-sm text-muted-foreground">Plan period ends {formatAppDateTime(account.periodEndsAt)}</p>}
    {account.note && <p className="text-sm text-muted-foreground">{account.note}</p>}
    {!!sectionErrors.length && <Alert variant="destructive"><AlertDescription>{sectionErrors.map((error) => sectionLabel(error.section)).join(", ")} unavailable.
      {missingSummary && " Check the signed-in browser and the summary sync."}
      {sessionRejected && " Update the session cookie and recreate the bridge."}</AlertDescription></Alert>}
    <div className={account.windows?.length && (account.available !== undefined || account.balance !== undefined || account.reserved !== undefined) ? "grid gap-4 xl:grid-cols-[1fr_2fr]" : "grid gap-4"}>
      <BalanceCard account={account} refreshing={refreshing} />
      <QuotaCard account={account} refreshing={refreshing} />
    </div>
    <UsageCard account={account} refreshing={refreshing} />
    {!!account.offers?.length && <OffersCard offers={account.offers} refreshing={refreshing} />}
    {account.accessibleModels && <details className="rounded-xl border bg-card p-4">
      <summary className="cursor-pointer font-medium">Models available to this key ({account.accessibleModels.length})</summary>
      <ul className="mt-3 grid gap-1 text-sm sm:grid-cols-2">{account.accessibleModels.map(id =>
        <li className="break-all" key={id}>{id}</li>)}</ul>
    </details>}
  </section>
}

const sectionLabels: Record<ProviderAccountSection, string> = {
  access: "Model access",
  balance: "Balance",
  offers: "Private offers",
  quota: "Quota",
  usage: "Usage",
}

function sectionLabel(section: ProviderAccountSection) {
  return sectionLabels[section]
}

const snapshotScopes = {
  account: "Shared account",
  key: "This key",
  organization: "Organization",
  provider: "Provider",
}

function SourceDetails({ provenance }: Pick<ProviderAccountDetail, "provenance">) {
  const snapshots = new Map<string, string[]>()
  for (const section of Object.keys(sectionLabels) as ProviderAccountSection[]) {
    const source = provenance?.[section]
    if (!source || source.access === "public" || section === "access" || section === "usage") continue
    const caption = source.access === "snapshot"
      ? `${snapshotScopes[source.scope]} snapshot captured ${formatAppDateTime(source.capturedAt)}`
      : snapshotScopes[source.scope]
    const sections = snapshots.get(caption) ?? []
    sections.push(sectionLabel(section))
    snapshots.set(caption, sections)
  }
  return Array.from(snapshots, ([caption, sections]) => <p key={caption} className="text-xs text-muted-foreground">
    {caption} · {sections.join(", ")}
  </p>)
}

const offerStates: Record<ProviderAccountOffer["state"], string> = {
  unavailable: "Unavailable",
  claimable: "Available to claim",
  joined: "Joined",
  automatic: "Automatic",
}

function keyed<T>(rows: T[], identify: (item: T) => string) {
  const seen = new Map<string, number>()
  return rows.map(item => {
    const id = identify(item)
    const occurrence = (seen.get(id) ?? 0) + 1
    seen.set(id, occurrence)
    return { key: JSON.stringify([id, occurrence]), item }
  })
}

function OffersCard({ offers, refreshing }: { offers: ProviderAccountOffer[]; refreshing: boolean }) {
  const [now, setNow] = useState(Date.now)
  const activeOffers = offers.filter(offer => Date.parse(offer.endsAt) > now && (!offer.daily || Date.parse(offer.daily.staleAt) > now))
  const nextExpiry = Math.min(...activeOffers.map(offer => Math.min(Date.parse(offer.endsAt), offer.daily ? Date.parse(offer.daily.staleAt) : Infinity)))
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return
    const timer = setTimeout(() => setNow(Date.now()), Math.min(nextExpiry - Date.now(), 2_147_483_647))
    return () => clearTimeout(timer)
  }, [nextExpiry, now])
  if (!activeOffers.length) return null
  return <Card aria-label="Private offers" className="relative" aria-busy={refreshing || undefined}>
    <RefreshScrim refreshing={refreshing} />
    <CardHeader><CardTitle>Private offers</CardTitle></CardHeader>
    <CardContent>
      <ul className="space-y-3">
        {keyed(activeOffers, offer => JSON.stringify([offer.name, offer.endsAt])).map(({ item: offer, key }) => <li key={key} className="text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{offer.name}</span>
            <Badge variant="secondary">{offerStates[offer.state]}</Badge>
            {offer.percent !== undefined && <span>{offer.percent}% off</span>}
          </div>
          {offer.daily && <div className="mt-2">
            <p>{offer.daily.remaining.toLocaleString("en-US")} of {offer.daily.limit.toLocaleString("en-US")} free tokens remaining</p>
            <progress className="w-full" aria-label="Daily workspace tokens remaining" value={offer.daily.remaining} max={offer.daily.limit} />
            <p className="text-xs text-muted-foreground">Input and output count together across this workspace. Standard billing applies after the allowance.</p>
            {Date.parse(offer.daily.resets) < Date.parse(offer.endsAt) && <p className="text-xs text-muted-foreground">Resets {formatAppDateTime(offer.daily.resets)} (07:00 WIB)</p>}
          </div>}
          <p className="mt-1 text-xs text-muted-foreground">Ends {formatAppDateTime(offer.endsAt)}</p>
          {!!offer.models.length && <p className="mt-1 break-words text-xs text-muted-foreground">Models {offer.models.join(", ")}</p>}
        </li>)}
      </ul>
    </CardContent>
  </Card>
}

function BalanceCard({ account, refreshing }: { account: ProviderAccount; refreshing: boolean }) {
  if (account.available === undefined && account.balance === undefined && account.reserved === undefined) return null
  return <Card className="relative" aria-busy={refreshing || undefined}>
    <RefreshScrim refreshing={refreshing} />
    <CardHeader><CardTitle variant="icon"><WalletIcon className="size-5" />{account.available === undefined ? "Balance" : "Available balance"}</CardTitle></CardHeader>
    <CardContent>
      {account.available !== undefined && <p className="text-3xl font-semibold tracking-tight">{account.available}</p>}
      {account.available !== undefined && <p className="mt-1 text-sm text-muted-foreground">{account.usageScope === "organization" ? "Organization credit balance" : "Available for new requests"}</p>}
      {(account.balance !== undefined || account.reserved !== undefined) && <div className="mt-6 space-y-3 border-t pt-4 text-sm">
        {account.balance !== undefined && <BalanceRow label="Total balance" value={account.balance} />}
        {account.reserved !== undefined && <BalanceRow label="Reserved" value={account.reserved} />}
      </div>}
    </CardContent>
  </Card>
}

function BalanceRow({ label, value }: { label: string; value: string }) {
  return <div className="flex justify-between gap-4"><span className="text-muted-foreground">{label}</span><span className="font-medium">{value}</span></div>
}

function QuotaCard({ account, refreshing }: { account: ProviderAccount; refreshing: boolean }) {
  if (!account.windows?.length) return null
  return <Card className="relative" aria-busy={refreshing || undefined}>
    <RefreshScrim refreshing={refreshing} />
    <CardHeader><CardTitle>Plan limits</CardTitle></CardHeader>
    <CardContent>
      <div className={account.windows.length === 1 ? "grid gap-5" : account.windows.length === 2 ? "grid gap-5 md:grid-cols-2" : "grid gap-5 md:grid-cols-3"}>
        {keyed(account.windows, window => window.label).map(({ item: window, key }) => <div key={key} className="min-w-0">
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className="font-medium">{window.label}</span>
            {window.percent !== undefined && <span className="text-muted-foreground">{window.percent}% used</span>}
          </div>
          {window.percent !== undefined && <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={`${window.label} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={window.percent}>
            <div className="h-full rounded-full bg-primary w-(--progress)" style={{ "--progress": `${window.percent}%` } as CSSProperties} />
          </div>}
          {window.remaining !== undefined && <p className="mt-3 text-sm">{window.remaining} remaining</p>}
          {window.used !== undefined && window.limit === undefined && <p className="mt-3 text-sm">{window.used} used</p>}
          {window.limit !== undefined && window.used === undefined && <p className="mt-3 text-sm">Limit {window.limit}</p>}
          {window.used !== undefined && window.limit !== undefined && <p className="mt-3 text-sm font-medium">{window.used} <span className="font-normal text-muted-foreground">/ {window.limit}</span></p>}
          {window.status && <p className="mt-3 text-sm text-muted-foreground">{window.status === "disabled" ? "Free models disabled" : window.status === "exhausted" ? "Allowance exhausted" : "Window not started"}</p>}
          {window.expiresText && <p className="mt-1 text-xs text-muted-foreground">Expires {window.expiresText}</p>}
          {window.resets && <p className="mt-1 text-xs text-muted-foreground">Resets {formatAppDateTime(window.resets)}</p>}
        </div>)}
      </div>
    </CardContent>
  </Card>
}

function UsageCard({ account, refreshing }: { account: ProviderAccount; refreshing: boolean }) {
  const stats = [
    { label: "Requests", value: account.requests },
    { label: "Input tokens", value: account.inputTokens },
    { label: "Output tokens", value: account.outputTokens },
    { label: "Charged", value: account.charge },
    { label: "Catalog value", value: account.catalogValue },
  ].filter((stat): stat is { label: string; value: string } => stat.value !== undefined)
  if (!stats.length && !account.models?.length) return null
  return <Card aria-label="Usage" className="relative" aria-busy={refreshing || undefined}>
    <RefreshScrim refreshing={refreshing} />
    <CardHeader>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <CardTitle variant="icon"><ActivityIcon className="size-5" />Usage</CardTitle>
        <span className="text-xs text-muted-foreground">{usageRange(account)}</span>
      </div>
    </CardHeader>
    <CardContent>
      {!!stats.length && <div className="grid grid-cols-2 gap-5 lg:grid-cols-5">
        {stats.map(stat => <div key={stat.label}>
          <p className="text-sm text-muted-foreground">{stat.label}</p>
          <p className="mt-1 text-xl font-semibold tracking-tight">{stat.value}</p>
        </div>)}
      </div>}
      {!!account.models?.length && <div className="mt-6 border-t pt-4">
        <div className="mb-3 flex justify-between text-sm">
          <span className="font-medium">Top models</span>
          <span className="text-muted-foreground">Requests</span>
        </div>
        <div className="space-y-3">
          {account.models.map(model => <div key={model.name} className="grid grid-cols-[minmax(0,1fr)_minmax(60px,2fr)_auto] items-center gap-4 text-sm">
            <span className="truncate">{model.name}</span>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={`${model.name} share of requests`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={model.share}>
              <div className="h-full rounded-full bg-primary/70 w-(--progress)" style={{ "--progress": `${model.share}%` } as CSSProperties} />
            </div>
            <span className="tabular-nums text-muted-foreground">{model.requests}</span>
          </div>)}
        </div>
      </div>}
      {account.catalogValue !== undefined && <p className="mt-4 text-xs text-muted-foreground">Catalog value is based on list prices, not necessarily the amount charged.</p>}
    </CardContent>
  </Card>
}

function usageRange(account: ProviderAccount) {
  if (account.usageScope === "organization") return "Organization total across all keys"
  if (!account.usageWindow) return "Usage window unavailable"
  return `Visible to this key · ${formatAppDateTime(account.usageWindow.start)} – ${formatAppDateTime(account.usageWindow.end)}`
}
