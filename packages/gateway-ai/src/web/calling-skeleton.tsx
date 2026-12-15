import { BoxesIcon, Code2Icon, Link2Icon, MicIcon, PhoneIcon, Settings2Icon } from "lucide-react"
import { LoadingCard, LoadingTable } from "@rawroute/ui/loading-layout"
import { Skeleton } from "@rawroute/ui/skeleton"

export function CallingSkeleton() {
  return <>
    <div className="flex flex-wrap items-center justify-between gap-4">
      <h1 className="text-2xl font-semibold tracking-tight">Voice &amp; Calling</h1>
      <div className="flex flex-wrap items-center gap-2"><span className="text-sm text-muted-foreground">Applying settings for</span><Skeleton className="h-8 w-36" /></div>
    </div>
    <div className="grid min-w-0 gap-4 lg:grid-cols-2">
      <LoadingCard title={<><MicIcon className="size-5" />Account voice</>} description="Applies to future Codex Live calls across apps.">
        <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex items-center gap-2"><Skeleton className="h-8 w-36" /><Skeleton className="size-8" /></div><Skeleton className="h-8 w-36" /></div>
        <Skeleton className="h-3 w-48 max-w-full" />
        <div className="divide-y border-t">{[0, 1, 2].map(index => <div key={index} className="flex items-center justify-between gap-3 py-3"><Skeleton className="h-4 w-40 max-w-full" /><Skeleton className="h-4 w-16 shrink-0" /></div>)}</div>
      </LoadingCard>
      <LoadingCard title={<><Link2Icon className="size-5" />Connect an app</>} description="Voice conversations with agent delegation" action={<Skeleton className="h-8 w-32" />}>
        <div className="space-y-3">{["Base URL", "Codex Live model ID", "POST endpoint", "Authorization · Uncapped workspace key"].map(label => <div key={label} className="space-y-1"><div className="text-sm font-medium">{label}</div><div className="flex items-center gap-2 rounded-lg border bg-muted/30 p-2"><Skeleton className="h-4 min-w-0 flex-1" /><Skeleton className="size-7 shrink-0" /></div></div>)}</div>
      </LoadingCard>
    </div>
    <LoadingCard title={<><BoxesIcon className="size-5" />Built-in models</>} description="Copy the gateway ID into your app. Availability reflects recent requests."><LoadingTable columns={["Service", "Gateway ID", "Provider ID", "Status"]} rows={10} /></LoadingCard>
    <LoadingCard title={<><Settings2Icon className="size-5" />Session options</>} description="Set these in the calling app. The account voice is saved in RawRoute."><div className="divide-y">{Array.from({ length: 7 }, (_, index) => <div key={index} className="flex flex-col gap-1 py-2 sm:flex-row sm:gap-4"><Skeleton className="h-4 w-32 sm:w-36 sm:shrink-0" /><Skeleton className="h-4 w-full max-w-xl" /></div>)}</div></LoadingCard>
    <LoadingCard title={<><Code2Icon className="size-5" />API endpoints</>} description="Use a workspace key on your backend. Issue short-lived credentials for browser calls."><div className="flex flex-col gap-3">{Array.from({ length: 12 }, (_, index) => <div key={index} className="contents">{index === 10 && <p className="text-xs text-muted-foreground">Account voice endpoints use a dashboard session and workspace scope.</p>}<div className="flex items-center gap-3"><Skeleton className="h-4 w-12 shrink-0" /><div className="flex min-w-0 flex-1 items-center gap-2 rounded-md border bg-muted/30 px-3 py-2"><Skeleton className="h-4 min-w-0 flex-1" /><Skeleton className="size-7 shrink-0" /></div></div></div>)}</div></LoadingCard>
    <LoadingCard title={<><PhoneIcon className="size-5" />Active calls</>}><div className="flex flex-wrap items-center justify-between gap-3"><Skeleton className="h-5 w-16" /><Skeleton className="h-4 w-28" /><Skeleton className="h-4 w-40" /><Skeleton className="h-4 w-20" /><Skeleton className="h-8 w-24" /></div></LoadingCard>
  </>
}
