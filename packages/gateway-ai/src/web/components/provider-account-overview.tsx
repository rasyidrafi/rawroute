import type { CSSProperties } from "react"
import { ActivityIcon, WalletIcon } from "lucide-react"
import { Badge } from "@rawroute/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@rawroute/ui/card"
import type { ProviderAccount, ProviderAccountSectionError } from "../../contracts/provider-account"
import { formatAppDateTime } from "@rawroute/observability/contracts/timezone"
import { Alert, AlertDescription } from "@rawroute/ui/alert"
import { RefreshScrim } from "@rawroute/ui/loading-layout"

/**
 * Neutral presentation for a provider account overview. Only fields present
 * on live data are rendered; absent values stay absent.
 */
export function ProviderAccountOverview({ account, fetchedAt, sectionErrors = [], refreshing = false }: { account: ProviderAccount; fetchedAt?: string; sectionErrors?: ProviderAccountSectionError[]; refreshing?: boolean }) {
  const failed = sectionErrors.filter((error) => error.section === "balance" || error.section === "quota" || error.section === "usage")
  return <section aria-label="Account overview" className="space-y-4">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="flex items-center gap-2">
        <h2 className="text-lg font-semibold tracking-tight">Account overview</h2>
        {account.plan && <Badge variant="secondary">{account.plan}</Badge>}
      </div>
      {fetchedAt && <span className="text-xs text-muted-foreground">Fetched {formatAppDateTime(fetchedAt)}</span>}
    </div>
    {!!failed.length && <Alert variant="destructive"><AlertDescription>{failed.map((error) => sectionLabel(error.section)).join(", ")} unavailable.</AlertDescription></Alert>}
    <div className={account.windows?.length && (account.available !== undefined || account.balance !== undefined || account.reserved !== undefined) ? "grid gap-4 xl:grid-cols-[1fr_2fr]" : "grid gap-4"}>
      <BalanceCard account={account} refreshing={refreshing} />
      <QuotaCard account={account} refreshing={refreshing} />
    </div>
    <UsageCard account={account} refreshing={refreshing} />
  </section>
}

function sectionLabel(section: ProviderAccountSectionError["section"]) {
  return section === "balance" ? "Balance" : section === "quota" ? "Quota" : "Usage"
}

function BalanceCard({ account, refreshing }: { account: ProviderAccount; refreshing: boolean }) {
  if (account.available === undefined && account.balance === undefined && account.reserved === undefined) return null
  return <Card className="relative" aria-busy={refreshing || undefined}>
    <RefreshScrim refreshing={refreshing} />
    <CardHeader><CardTitle variant="icon"><WalletIcon className="size-5" />Available balance</CardTitle></CardHeader>
    <CardContent>
      {account.available !== undefined && <p className="text-3xl font-semibold tracking-tight">{account.available}</p>}
      <p className="mt-1 text-sm text-muted-foreground">Available for new requests</p>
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
        {account.windows.map(window => <div key={window.label} className="min-w-0">
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className="font-medium">{window.label}</span>
            <span className="text-muted-foreground">{window.percent}% used</span>
          </div>
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={`${window.label} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={window.percent}>
            <div className="h-full rounded-full bg-primary w-(--progress)" style={{ "--progress": `${window.percent}%` } as CSSProperties} />
          </div>
          {window.used !== undefined && window.limit !== undefined && <p className="mt-3 text-sm font-medium">{window.used} <span className="font-normal text-muted-foreground">/ {window.limit}</span></p>}
          {window.status && <p className="mt-3 text-sm text-muted-foreground">{window.status === "disabled" ? "Free models disabled" : window.status === "exhausted" ? "Allowance exhausted" : "Window not started"}</p>}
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
  if (!account.usageWindow) return "Usage window unavailable"
  return `Visible to this key · ${formatAppDateTime(account.usageWindow.start)} – ${formatAppDateTime(account.usageWindow.end)}`
}
