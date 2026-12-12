import type { CSSProperties } from "react"
import { Link } from "react-router"
import { AlertTriangleIcon, CoinsIcon, KeyRoundIcon, WalletIcon } from "lucide-react"
import { formatAppDateTime } from "@rawroute/observability/contracts/timezone"
import { Badge } from "@rawroute/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@rawroute/ui/card"
import { LoadingTable } from "@rawroute/ui/loading-layout"
import { DashboardPage } from "@rawroute/ui/page-layout"
import { Skeleton } from "@rawroute/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@rawroute/ui/table"
import type { ProviderAccountDetail, ProviderAccountQuotaWindow } from "../../contracts/provider-account"
import { providerApiKeyPagePath } from "../../contracts/pages"

const columns = ["Key", "Period", "Used", "Limit", "Usage", "Resets"]
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format

function summary(details: ProviderAccountDetail[]) {
  const monthly = details.flatMap(detail => detail.account?.windows?.flatMap(window =>
    window.label === "Key budget (monthly)" && window.amounts?.unit === "USD" ? [window.amounts] : []) ?? [])
  const used = monthly.reduce((sum, amount) => sum + amount.used, 0)
  const limit = monthly.reduce((sum, amount) => sum + amount.limit, 0)
  const reporting = details.filter(detail => detail.status === "supported" && !!detail.account && (!!detail.account.windows?.length || detail.account.available !== undefined || detail.account.balance !== undefined || detail.account.reserved !== undefined || detail.account.requests !== undefined || detail.account.charge !== undefined))
  const nearLimit = details.filter(detail => detail.account?.windows?.some(window => window.percent !== undefined && window.percent >= 90)).length
  const fetchedAt = details.map(detail => detail.fetchedAt).filter((value): value is string => !!value).sort()[0]
  const cards = [
    { label: "Monthly spend", value: monthly.length ? money(used) : "—", description: monthly.length ? `Across ${monthly.length} monthly USD limits` : "No monthly USD limits available", icon: CoinsIcon },
    { label: "Remaining", value: monthly.length ? money(Math.max(0, limit - used)) : "—", description: monthly.length ? `Of ${money(limit)} monthly allowance` : "No monthly USD limits available", icon: WalletIcon },
    { label: "Reporting keys", value: `${reporting.length} of ${details.length}`, description: `${new Set(reporting.map(detail => detail.provider.id)).size} providers reporting usage`, icon: KeyRoundIcon },
    { label: "Near limit", value: `${nearLimit} ${nearLimit === 1 ? "key" : "keys"}`, description: "90% or more used", icon: AlertTriangleIcon },
  ]
  return { cards, fetchedAt }
}

export function UsageLimitsContent({ details }: { details?: ProviderAccountDetail[] }) {
  const loading = details === undefined
  const { cards, fetchedAt } = summary(details ?? [])
  return <DashboardPage spacing="compact" aria-busy={loading || undefined} aria-label={loading ? "Loading usage and limits" : undefined} data-slot={loading ? "dashboard-content-skeleton" : undefined}>
    <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-semibold tracking-tight">Usage summary</h2>{!loading && fetchedAt && <span className="text-xs text-muted-foreground">Fetched {formatAppDateTime(fetchedAt)}</span>}</div>
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">{cards.map(({ label, value, description, icon: Icon }) => <Card key={label}><CardHeader>
      <div className="flex items-center justify-between gap-2"><CardDescription>{label}</CardDescription><Icon className="size-4 text-muted-foreground" /></div>
      <CardTitle variant="metric">{loading ? <Skeleton className="h-9 w-28" /> : value}</CardTitle>
    </CardHeader><CardContent><div className="text-xs text-muted-foreground">{loading ? <Skeleton className="h-4 w-40 max-w-full" /> : description}</div></CardContent></Card>)}</div>
    <Card><CardHeader><CardTitle variant="icon"><KeyRoundIcon className="size-5" />Provider keys</CardTitle></CardHeader><CardContent>{loading ? <LoadingTable columns={columns} rows={5} /> : <Table><TableHeader><TableRow>{columns.map(column => <TableHead key={column}>{column}</TableHead>)}</TableRow></TableHeader><TableBody>{details.length ? details.flatMap(detail => {
      const windows = detail.account?.windows
      return windows?.length ? windows.map((window, index) => <KeyRow key={`${detail.provider.id}:${detail.apiKey.id}:${index}`} detail={detail} window={window} />) : [<KeyRow key={`${detail.provider.id}:${detail.apiKey.id}`} detail={detail} />]
    }) : <TableRow><TableCell colSpan={columns.length} variant="muted">No provider keys found.</TableCell></TableRow>}</TableBody></Table>}</CardContent></Card>
  </DashboardPage>
}

function KeyRow({ detail, window }: { detail: ProviderAccountDetail; window?: ProviderAccountQuotaWindow }) {
  const path = providerApiKeyPagePath(detail.provider.id, detail.apiKey.id)
  return <TableRow>
    <TableCell>
      {detail.status === "unsupported" && !detail.message ? detail.apiKey.name : <Link className="font-medium hover:underline" to={path}>{detail.apiKey.name}</Link>}
      <div className="text-xs text-muted-foreground">{detail.provider.name}</div>
      {detail.sectionErrors.length > 0 && <div className="text-xs text-muted-foreground">{detail.sectionErrors.map(error => error.section).join(", ")} unavailable</div>}
    </TableCell>
    <PeriodCell detail={detail} window={window} />
    <TableCell>{window ? <WindowUsage window={window} /> : <AccountUsage detail={detail} />}</TableCell>
    <TableCell>{window?.limit ?? "—"}</TableCell>
    <TableCell>{window?.percent !== undefined ? <QuotaProgress name={detail.apiKey.name} label={window.label} percent={window.percent} /> : "—"}</TableCell>
    <TableCell variant="muted">{window?.resets ? formatAppDateTime(window.resets) : window?.expiresText ? `Expires ${window.expiresText}` : "—"}</TableCell>
  </TableRow>
}

function AccountUsage({ detail }: { detail: ProviderAccountDetail }) {
  const account = detail.account
  if (detail.status === "error") return <Badge variant="secondary">Usage unavailable</Badge>
  if (detail.status === "unsupported" && detail.message) return <Badge variant="secondary">Confirmation required</Badge>
  if (account?.available !== undefined) return <>{account.available} available</>
  if (account?.balance !== undefined) return <>{account.balance} balance</>
  if (account?.reserved !== undefined) return <>{account.reserved} reserved</>
  if (account?.charge !== undefined) return <>{account.charge} charged</>
  if (account?.requests !== undefined) return <>{account.requests} requests</>
  return <Badge variant="secondary">Usage unsupported</Badge>
}

function WindowUsage({ window }: { window: ProviderAccountQuotaWindow }) {
  const statuses = { disabled: "Free models disabled", exhausted: "Allowance exhausted", "not-started": "Window not started" }
  return <>{window.used ?? "—"}
    {window.remaining && <p className="text-xs text-muted-foreground">{window.remaining} remaining</p>}
    {window.status && <p className="text-xs text-muted-foreground">{statuses[window.status]}</p>}
  </>
}

function QuotaProgress({ name, label, percent }: { name: string; label: string; percent: number }) {
  return <div className="flex min-w-32 items-center gap-3">
    <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={`${name} ${label} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
      <div className={`h-full rounded-full w-(--progress) ${percent >= 90 ? "bg-warning" : "bg-primary"}`} style={{ "--progress": `${percent}%` } as CSSProperties} />
    </div>
    <span className="text-xs tabular-nums">{percent}%</span>
  </div>
}

function PeriodCell({ detail, window }: { detail: ProviderAccountDetail; window?: ProviderAccountQuotaWindow }) {
  const scope = window ? detail.provenance?.quota?.scope : detail.provenance?.balance?.scope ?? detail.provenance?.usage?.scope
  const scopeLabel = scope && { account: "Shared account", organization: "Organization", provider: "Provider", key: "" }[scope]
  return <TableCell>{window?.label ?? (scopeLabel || "—")}{window && scopeLabel && <div className="text-xs text-muted-foreground">{scopeLabel}</div>}</TableCell>
}
