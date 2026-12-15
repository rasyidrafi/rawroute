import { callingEndpoints } from "./calling-endpoints"
import { ArrowLeftIcon, AudioLinesIcon, BookOpenIcon, BoxesIcon, ChevronRightIcon, Code2Icon, MicIcon, MonitorIcon, PhoneIcon, Settings2Icon, Volume2Icon } from "lucide-react"
import { LoadingCard, LoadingTable } from "@rawroute/ui/loading-layout"
import { Skeleton } from "@rawroute/ui/skeleton"
import { builtInCodexModels } from "../contracts/catalog"

export function CallingSkeleton() {
  return <>
    <div className="flex flex-wrap items-center justify-between gap-4">
      <h1 className="text-2xl font-semibold tracking-tight">Voice &amp; Calling</h1>
      <div className="flex flex-wrap items-center gap-2"><span className="text-sm text-muted-foreground">Applying settings for</span><Skeleton className="h-8 w-36" /></div>
    </div>
    <div className="grid min-w-0 gap-4 lg:grid-cols-2">
      <LoadingCard title={<><MicIcon className="size-5" />Account voice</>} description="Applies to future Codex Live calls across apps.">
        <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex items-center gap-2"><Skeleton className="h-8 w-36" /><Skeleton className="h-8 w-24" /></div><Skeleton className="h-8 w-36" /></div>
        <Skeleton className="h-4 w-48 max-w-full" />
        <div className="divide-y border-t">{[0, 1, 2].map(index => <div key={index} className="flex items-center justify-between gap-3 py-3"><Skeleton className="h-4 w-40 max-w-full" /><Skeleton className="h-4 w-16 shrink-0" /></div>)}</div>
      </LoadingCard>
      <LoadingCard title={<><BookOpenIcon className="size-5" />Choose a service</>} description="Open a service for setup, settings and API endpoints.">
        <div>{Object.entries(callingGuides).map(([variant, { icon: Icon }]) => <div key={variant} aria-hidden="true" className="flex items-center gap-3 rounded-lg border border-transparent px-2.5 py-2.5">
          <Icon className="size-5 shrink-0" />
          <div className="min-w-0 flex-1 space-y-2"><Skeleton className="h-4 w-24 max-w-full" /><Skeleton className="h-4 w-48 max-w-full" /></div>
          <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
        </div>)}</div>
      </LoadingCard>
    </div>
    <LoadingCard title={<><BoxesIcon className="size-5" />Built-in models</>} description="Copy the gateway ID into your app. Availability reflects recent requests.">
      <LoadingTable columns={["Service", "Gateway ID", "Provider ID", "Status", ""]} rows={builtInCodexModels.length} />
    </LoadingCard>
    <ActiveCallsSkeleton />
  </>
}

const callingGuides = {
  "calling-live": { service: "live", title: "Codex Live", icon: PhoneIcon, connection: "Connect the microphone and speaker", optional: "Handle delegated tasks", finish: "End the call" },
  "calling-realtime": { service: "realtime", title: "Realtime", icon: AudioLinesIcon, connection: "Connect the microphone and speaker", optional: "Add function tools", finish: "End the call" },
  "calling-skydive": { service: "skydive", title: "Skydive", icon: MonitorIcon, connection: "Share a screen", optional: "Handle annotations and actions", finish: "End the screen share" },
  "calling-dictation": { service: "dictation", title: "Dictation", icon: MicIcon, request: "Upload a recording", snippet: "Transcribe audio", finish: "Use the transcript" },
  "calling-speech": { service: "speech", title: "Speech", icon: Volume2Icon, request: "Generate an MP3", snippet: "Create speech", finish: "Play the result" },
} as const

type CallingGuideVariant = keyof typeof callingGuides

function GuideField({ label }: { label?: string }) {
  return <div className="min-w-0 space-y-1" data-slot="calling-guide-loading-field">
    {label ? <div className="text-sm font-medium">{label}</div> : <Skeleton className="h-5 w-28 max-w-full" />}
    <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-2">
      <Skeleton className="h-4 w-56 max-w-full" /><Skeleton className="size-7 shrink-0" />
    </div>
  </div>
}

function GuideSnippet({ title, rows, language = "cURL" }: { title: string; rows: number; language?: string }) {
  return <div className="min-w-0 overflow-hidden rounded-lg border">
    <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2 text-sm">
      <span className="min-w-0 flex-1">{title}</span><span className="text-xs text-muted-foreground">{language}</span><Skeleton className="size-7 shrink-0" />
    </div>
    <div className="space-y-2 bg-muted/30 p-4 sm:space-y-3" aria-hidden="true">
      {Array.from({ length: rows }, (_, index) => <Skeleton key={index} className={index % 2 ? "h-2.5 w-48 max-w-full" : "h-2.5 w-72 max-w-full"} />)}
    </div>
  </div>
}

type CallGuide = Extract<(typeof callingGuides)[CallingGuideVariant], { connection: string }>

function CallSetupSkeleton({ guide }: { guide: CallGuide }) {
  return <>
    <li className="min-w-0 space-y-2">
      <h2 className="font-medium">{guide.service === "skydive" ? "Issue a temporary client secret" : "Create a WebRTC call"}</h2>
      <Skeleton className="h-4 w-xl max-w-full" />
      {guide.service === "skydive" ? <>
        <GuideSnippet title="Create a client secret" rows={14} />
        <Skeleton className="h-4 w-xl max-w-full" />
      </> : <GuideSnippet title="call.mjs" language="JavaScript" rows={guide.service === "live" ? 65 : 43} />}
    </li>
    <li className="min-w-0 space-y-2">
      <h2 className="font-medium">{guide.connection}</h2>
      <Skeleton className="h-4 w-xl max-w-full" />
      <div className="text-sm font-medium">View client example · TypeScript</div>
    </li>
    <li className="min-w-0 space-y-2">
      <h2 className="font-medium">{guide.optional} {guide.service !== "live" && <span className="ml-1 text-xs font-normal text-muted-foreground">Optional</span>}</h2>
      <Skeleton className="h-4 w-xl max-w-full" />
      {guide.service === "live" && <>
        <div className="text-sm font-medium">View delegation example · JavaScript</div>
        <Skeleton className="h-4 w-xl max-w-full" />
      </>}
    </li>
  </>
}

export function CallingGuideSkeleton({ variant }: { variant: CallingGuideVariant }) {
  const guide = callingGuides[variant]
  const Icon = guide.icon
  return <>
    <div className="-ml-3 flex h-8 items-center gap-2 px-3 text-sm font-medium text-muted-foreground"><ArrowLeftIcon className="size-4" />Back to Voice &amp; Calling</div>
    <LoadingCard title={<div className="flex min-w-0 items-center gap-3">
      <span className="flex size-12 shrink-0 items-center justify-center rounded-lg border bg-muted/30"><Icon className="size-6" /></span>
      <div className="min-w-0 space-y-1"><h1 className="text-2xl font-semibold tracking-tight">Set up {guide.title}</h1><Skeleton className="h-4 w-96 max-w-full" /></div>
    </div>}>
      <ol className="min-w-0 list-decimal space-y-6 pl-6 marker:font-medium">
        <li className="min-w-0 space-y-2">
          <h2 className="font-medium">Get a workspace key</h2>
          <Skeleton className="h-4 w-xl max-w-full" />
          <Skeleton className="h-8 w-44 max-w-full" />
        </li>
        {variant === "calling-dictation" && <li className="min-w-0 space-y-2">
          <h2 className="font-medium">Transcribe live audio</h2>
          <Skeleton className="h-4 w-xl max-w-full" />
          <div className="text-sm font-medium">View streaming example · Node.js</div>
        </li>}
        {"connection" in guide ? <CallSetupSkeleton guide={guide} /> : <li className="min-w-0 space-y-2">
          <h2 className="font-medium">{guide.request}</h2>
          <Skeleton className="h-4 w-xl max-w-full" />
          <GuideSnippet title={guide.snippet} rows={variant === "calling-dictation" ? 6 : 10} />
        </li>}
        <li className="min-w-0 space-y-2"><h2 className="font-medium">{guide.finish}</h2><Skeleton className="h-4 w-xl max-w-full" /></li>
      </ol>
    </LoadingCard>
    <LoadingCard title={<><Settings2Icon className="size-5" />{"connection" in guide ? "Session settings" : "Request options"}</>} description={<Skeleton className="h-4 w-xl max-w-full" />}>
      {variant === "calling-realtime" && <div className="space-y-1"><div className="text-sm font-medium">Model</div><Skeleton className="h-9 w-52 max-w-full" /></div>}
      {variant === "calling-dictation" && <GuideField label="Live model ID" />}
      <GuideField label={variant === "calling-dictation" ? "File model ID" : "Gateway model ID"} />
      <GuideField label="Base URL" />
    </LoadingCard>
    <LoadingCard title={<><Code2Icon className="size-5" />API endpoints</>}>
      {callingEndpoints(guide.service, "codex/gpt-realtime").map(({ path }) => <GuideField key={path} />)}
      {variant === "calling-live" && <><p className="text-xs text-muted-foreground">Account voice settings require a workspace dashboard session.</p><GuideField label="GET · PATCH account voice" /></>}
    </LoadingCard>
  </>
}

export function ActiveCallsSkeleton() {
  return <LoadingCard title={<><AudioLinesIcon className="size-5" />Active calls</>} action={<Skeleton className="h-8 w-24" />}>
      <LoadingTable columns={["API key", "Account", "Status", "Duration", ""]} rows={1} />
    </LoadingCard>
}
