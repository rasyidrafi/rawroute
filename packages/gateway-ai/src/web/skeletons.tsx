import { RadarCard } from "./components/codex-reset-radar"
import { ProviderModelLoadingActions, ProviderModelsSkeleton } from "./components/provider-model-layout"
import { HistoryCard } from "./components/provider-repricing-history"
import { CombosTableSkeleton } from "./components/routing-table-layout"
import { OverviewSkeleton } from "./components/overview-view"
import { RequestLogsView } from "./components/request-logs-view"
import { ImagesSkeleton } from "./components/images-view"
import { BoxesIcon, Clock3Icon, KeyRoundIcon, LinkIcon, ListOrderedIcon, PencilIcon, PlusIcon, RefreshCwIcon, RouteIcon, SaveIcon, SearchIcon, Share2Icon, TriangleAlertIcon, WalletCardsIcon } from "lucide-react"
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@rawroute/ui/card"
import { Button } from "@rawroute/ui/button"
import { Input } from "@rawroute/ui/input"
import { IntegrationsView } from "./components/integrations-view"
import { IntegrationDetailView } from "./components/integrations/detail-view"
import { Skeleton } from "@rawroute/ui/skeleton"
import { LoadingCard, LoadingTable } from "@rawroute/ui/loading-layout"
import { DashboardPage } from "@rawroute/ui/page-layout"
import { UsageLimitsContent } from "./components/usage-limits-content"
import { UsageSkeleton } from "./components/usage-skeleton"
import { LinkedServersSkeleton } from "./components/linked-servers-view"
import { KeyUsageSkeleton } from "./components/key-usage-skeleton"
import { CallingGuideSkeleton, CallingSkeleton } from "./calling-skeleton"
import { codexBaseUrl } from "../contracts/codex"
import { aiPages } from "../contracts/pages"

type DashboardSkeletonVariant = typeof aiPages[keyof typeof aiPages]["skeleton"]
export const aiSkeletons = Object.fromEntries(Object.entries(aiPages).map(([id, page]) => [id, <AiContentSkeleton key={id} variant={page.skeleton} />]))

export function AiContentSkeleton({ variant }: { variant: DashboardSkeletonVariant }) {
  if (variant === "overview") return <OverviewSkeleton />
  if (variant === "images" || variant === "images-guide") return <ImagesSkeleton guide={variant === "images-guide"} />
  if (variant === "integrations") return <IntegrationsView />
  if (variant === "integration-opencode") return <IntegrationDetailView integration="opencode" />
  if (variant === "integration-codex") return <IntegrationDetailView integration="codex" />
  return <StandardDashboardSkeleton variant={variant} />
}

function StandardDashboardSkeleton({ variant }: { variant: Exclude<DashboardSkeletonVariant, "overview" | "images" | "images-guide" | "integrations" | "integration-opencode" | "integration-codex"> }) {
  if (variant === "request-logs") return <RequestLogsView />
  if (variant === "usage-limits") return <UsageLimitsContent />
  if (variant === "linked-servers") return <LinkedServersSkeleton />
  if (variant === "usage") return <UsageSkeleton />
  if (variant === "key-usage") return <KeyUsageSkeleton />
  const content = {
    "endpoint-key": <EndpointKeySkeleton />,
    "providers": <ProvidersSkeleton />,
    "aliases": <AliasesSkeleton />,
    "provider-detail": <ProviderDetailSkeleton codex={false} />,
    "codex-detail": <ProviderDetailSkeleton codex />,
    "provider-key-detail": <ProviderApiKeyDetailSkeleton />,
    "budgets": <BudgetsSkeleton />,
    "realtime": <CallingSkeleton />,
    "calling-realtime": <CallingGuideSkeleton variant="calling-realtime" />,
    "calling-skydive": <CallingGuideSkeleton variant="calling-skydive" />,
    "calling-dictation": <CallingGuideSkeleton variant="calling-dictation" />,
    "calling-speech": <CallingGuideSkeleton variant="calling-speech" />,
  }
  const normal = variant === "budgets" || variant.startsWith("calling-")
  return <DashboardPage spacing={normal ? "normal" : "wide"} width="default" aria-busy="true" aria-label="Loading dashboard" data-slot="dashboard-content-skeleton" data-variant={variant}>
    {content[variant]}
  </DashboardPage>
}

function ProviderApiKeyDetailSkeleton() {
  return <>
    <div>
      <Skeleton className="mb-3 h-8 w-36" />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div><Skeleton className="h-8 w-56 max-w-full" /></div>
        <Skeleton className="h-8 w-24" />
      </div>
    </div>
    <section aria-label="Account overview" className="space-y-4">
      <div className="flex items-center justify-between"><h2 className="text-lg font-semibold tracking-tight">Account overview</h2><Skeleton className="h-4 w-28" /></div>
      <LoadingCard title="Plan limits"><div className="grid gap-5 md:grid-cols-2">{[0, 1].map(index => <div key={index}><Skeleton className="h-4 w-20" /><Skeleton className="mt-3 h-2 w-full" /><Skeleton className="mt-3 h-4 w-32" /></div>)}</div></LoadingCard>
    </section>
  </>
}

function EndpointKeySkeleton() {
  return <><LoadingCard title={<><RouteIcon className="size-5" />API Endpoint</>} description="Use this base URL with the native protocol endpoint supported by each model."><div className="flex items-center gap-3 rounded-lg border bg-muted/30 p-3"><Skeleton className="h-5 w-16 shrink-0" /><Skeleton className="h-5 min-w-0 flex-1" /><Skeleton className="size-7 shrink-0" /></div></LoadingCard>
    <Card><CardHeader><CardTitle variant="icon"><TriangleAlertIcon className="size-5 text-destructive" />Dangerously Open Mode</CardTitle><CardDescription>Automatically register unknown API keys on their first request.</CardDescription><CardAction><Button variant="outline" disabled>Activate</Button></CardAction></CardHeader></Card>
    <LoadingCard title="Gateway API keys" description="Use a workspace API key to connect your app." action={<Button disabled><PlusIcon />Create key</Button>}><div className="flex flex-col gap-3">{Array.from({ length: 3 }, (_, index) => <div key={index} className="flex items-center gap-3 rounded-lg border bg-muted/30 p-3"><div className="flex min-w-0 flex-1 flex-col gap-2"><Skeleton className="h-4 w-40 max-w-full" /><Skeleton className="h-3 w-56 max-w-full" /></div>{[0, 1, 2].map(key => <Skeleton key={key} className="size-7 shrink-0" />)}</div>)}</div></LoadingCard></>
}

function ProvidersSkeleton() {
  return <><LoadingCard title="Providers" description="Choose a provider to manage its connection settings and upstream API keys." action={<Button disabled><PlusIcon />Add provider</Button>}><LoadingTable columns={["Provider", "Prefix", "Protocol", "Origin", "API keys", "Models", ""]} /></LoadingCard><LoadingCard title={<><LinkIcon className="size-5" />Codex Providers</>} description="Connect or manage your Codex accounts."><LoadingTable columns={["Provider", "Prefix", "Protocol", "Accounts", "Models", ""]} rows={1} /></LoadingCard></>
}

function AliasesSkeleton() {
  return <><LoadingCard title={<><ListOrderedIcon />Combos</>} description="Select one model to create an alias, or multiple models to try in fallback order." action={<Button disabled><PlusIcon />Add combo</Button>}><CombosTableSkeleton /></LoadingCard><LoadingCard title={<><Share2Icon />Shared Models</>} description="Read-only models shared into this workspace. Add one to a combo to give it a local gateway ID."><LoadingTable columns={["Model", "Source workspace", "Status", "Action"]} /></LoadingCard></>
}

function ProviderDetailSkeleton({ codex }: { codex: boolean }) {
  return <>
    <div><Skeleton className="mb-3 h-8 w-28" /><Skeleton className="h-8 w-56 max-w-full" /><Skeleton className="mt-1 h-5 w-40" /></div>
    <LoadingCard title="Provider details"
      action={codex ? <Button size="sm" variant="outline" disabled><PencilIcon />Edit</Button> : true}
      description={codex ? <span className="font-mono">{codexBaseUrl}</span> : <Skeleton className="h-5 w-64 max-w-full" />}>
      <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">{["Gateway prefix", "Protocol", "Authentication", "Prompt cache key", ...(codex ? ["Reasoning summaries"] : []), codex ? "Configured accounts" : "Configured keys", "Configured models"].map(label => <div key={label}><div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</div><Skeleton className="mt-1 h-5 w-24 max-w-full" /></div>)}</div>
    </LoadingCard>
    {codex && <RadarCard />}
    {codex && <LoadingCard title="Auto redeem" description="Automatically use reset credits for your Codex accounts."><div className="@container space-y-4">
      <div className="grid gap-4 @xl:grid-cols-2">{["Before credits expire", "When weekly quota runs out"].map(label => <div key={label} className="flex items-start gap-3 text-sm"><Skeleton className="size-4 shrink-0" /><div className="grid flex-1 gap-1"><span className="font-medium">{label}</span><Skeleton className="h-5 w-full" /></div></div>)}</div>
      <div className="border-t pt-3"><h3 className="text-sm font-medium">Account status</h3><div className="flex items-center justify-between gap-3 py-2"><Skeleton className="h-5 w-32" /><Skeleton className="h-5 w-20" /></div></div>
    </div></LoadingCard>}
    <LoadingCard title={<><KeyRoundIcon className="size-5" />{codex ? "Accounts" : "API keys"}</>} description={codex ? "Accounts are tried from top to bottom." : "Keys are selected automatically. When keys are equally busy, higher keys are preferred."} action><LoadingTable columns={codex ? ["", "Name", "Plan", "Status", "Usage Limits", "Unused Resets", "Created", ""] : ["", "Name", "Local limits", "Status", "Created", ""]} /></LoadingCard>
    <LoadingCard title={<><BoxesIcon className="size-5" />Models</>} description={codex ? <Skeleton className="h-5 w-48" /> : "Choose which models your apps can use."} action={<ProviderModelLoadingActions codex={codex} />}>
      <ProviderModelsSkeleton codex={codex} />
    </LoadingCard>
    <HistoryCard />
  </>
}

function BudgetsSkeleton() {
  return <>
    <LoadingCard title={<><Clock3Icon className="size-5" />Budget reset</>} description="Choose when budgets reset for all keys.">
      <div className="flex flex-col gap-4">
        <Skeleton className="h-16 w-full" />
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex min-w-0 basis-48 grow flex-col gap-2"><span className="text-sm font-medium">Window anchor</span><Skeleton className="h-8 w-full" /></div>
          <Skeleton className="h-8 min-w-0 basis-64 grow" />
          <Button className="w-full sm:w-auto" disabled><SaveIcon />Save window</Button>
        </div>
      </div>
    </LoadingCard>
    <LoadingCard title={<><WalletCardsIcon className="size-5" />Budgets</>} description="Weekly USD limits for gateway API keys. Existing keys remain unlimited until configured." action={<Button variant="outline" disabled><RefreshCwIcon />Refresh</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">{["Total budget allocated", "Total budget used"].map(title => <div key={title} className="rounded-xl border bg-muted/20 p-4"><div className="text-sm font-medium">{title}</div><Skeleton className="mt-2 h-8 w-28" /><Skeleton className="mt-3 h-4 w-full" /></div>)}</div>
      <div className="flex flex-wrap items-end gap-3"><Skeleton className="h-8 min-w-0 basis-64 grow" /><Skeleton className="h-8 min-w-0 basis-40 grow" /><Button className="w-full sm:w-auto" disabled><SaveIcon />Create budget</Button></div>
      <Skeleton className="h-8 w-64 max-w-full" />
      <div className="flex flex-col gap-4">
        <div className="rounded-xl border">
          <div className="flex flex-col gap-4 border-b bg-muted/10 p-4 sm:flex-row sm:items-start sm:justify-between"><div><div className="font-medium">Unlimited Mode</div><p className="mt-1 text-sm text-muted-foreground">Activate a temporary budget bypass while keeping expensive models blocked.</p></div><Skeleton className="h-9 w-40 shrink-0" /></div>
          <div className="flex flex-col gap-3 p-4">
            <div className="text-sm font-medium">Excluded models</div><Skeleton className="h-5 w-20" /><p className="text-xs text-muted-foreground">Exclude a combo to block its gateway ID, or a local model to block it across combos. Shared members also follow the owner workspace rules.</p>
            <div className="overflow-hidden rounded-lg border"><div className="p-1 pb-0"><div className="relative flex h-8 items-center rounded-lg border border-input/30 bg-input/30"><SearchIcon className="pointer-events-none absolute left-2 size-4 opacity-50" /><Input disabled aria-label="Search excluded models" placeholder="Search name, ID, or provider..." variant="inline" inset="icon" /></div></div><div className="p-1"><Skeleton className="m-2 h-3 w-24" />{[0, 1, 2].map(key => <div key={key} className="flex items-center gap-3 px-2 py-1.5"><div className="flex min-w-0 flex-1 flex-col gap-2"><Skeleton className="h-4 w-40 max-w-full" /><Skeleton className="h-3 w-56 max-w-full" /></div><Skeleton className="size-4 shrink-0" /></div>)}</div></div>
            <div className="flex flex-col gap-3 rounded-lg border p-3 text-sm sm:flex-row sm:items-center sm:justify-between"><span className="text-muted-foreground">Saved changes apply to new requests immediately. Running requests are not interrupted.</span><Button disabled><SaveIcon />Save exclusions</Button></div>
          </div>
        </div>
        <div className="rounded-xl border"><div className="border-b px-4 py-3"><div className="font-medium">Unlimited Mode history</div><div className="text-sm text-muted-foreground">Each activation is recorded as its own session.</div></div><LoadingTable columns={["Started", "Ended", "Duration", "Result"]} rows={1} /></div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2"><div><div className="text-sm font-medium">Budget usage</div><div className="text-xs text-muted-foreground">Usage is measured across the shared budget window.</div></div><div className="flex min-w-0 max-w-full items-center gap-2"><span className="shrink-0 text-xs font-medium text-muted-foreground">Order rows by</span><Skeleton className="h-8 w-44 min-w-0 shrink sm:flex-none" /></div></div>
      <LoadingTable columns={["Key", "Status", "Limit", "Usage", ""]} />
    </LoadingCard>
  </>
}
