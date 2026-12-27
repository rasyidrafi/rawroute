import { useRef, useState } from "react"
import { Link } from "react-router"
import useSWR from "swr"
import { ChevronRightIcon, CodeXmlIcon, DownloadIcon, ExpandIcon, ImageIcon, SlidersHorizontalIcon, SparklesIcon } from "lucide-react"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Button, buttonVariants } from "@rawroute/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@rawroute/ui/card"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { DashboardPage } from "@rawroute/ui/page-layout"
import { FormField, LoadError } from "@rawroute/ui/resource-feedback"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rawroute/ui/select"
import { Skeleton } from "@rawroute/ui/skeleton"
import { Textarea } from "@rawroute/ui/textarea"
import type { ApiKey } from "../../contracts/domain"
import { aiPagePaths } from "../../contracts/pages"
import { imagePath, initialSettings, type ImageSettings } from "./image-examples"
import { ImagesGuide } from "./images-guide"

type Result = { src: string; format: string; model: string; size?: string }
type ImageResponse = { data?: { b64_json?: string }[]; size?: string; output_format?: string }
const sizes = { "1024x1024": "Square · 1024 × 1024", "1536x1024": "Landscape · 1536 × 1024", "1024x1536": "Portrait · 1024 × 1536", auto: "Auto" }
const models = { "codex/gpt-image-2": "codex/gpt-image-2", "codex/gpt-image-1.5": "codex/gpt-image-1.5" }
const formats = { png: "PNG", jpeg: "JPEG", webp: "WebP" }

function Choice({ label, value, options, change }: { label: string; value: string; options: Record<string, string>; change: (value: string) => void }) {
  return <FormField label={label}><Select value={value} onValueChange={next => { if (next) change(next) }} itemToStringLabel={id => options[id] ?? id}>
    <SelectTrigger className="w-full" aria-label={label}><SelectValue placeholder="Select a key" /></SelectTrigger>
    <SelectContent>{Object.entries(options).map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}</SelectContent>
  </Select></FormField>
}

function ImageResult({ result, busy }: { result?: Result; busy: boolean }) {
  const [open, setOpen] = useState(false)
  return <Card><CardHeader><CardTitle variant="icon"><ImageIcon className="size-5" />Result</CardTitle></CardHeader>
    <CardContent className="flex flex-1" aria-live="polite"><div className="flex min-w-0 flex-1 flex-col gap-4">
      {result ? <>
        <img src={result.src} alt="Generated result" className="mx-auto aspect-square w-full max-w-[400px] rounded-lg bg-muted object-contain" />
        <p className="text-sm text-muted-foreground">{[result.size?.replace("x", " × "), result.format.toUpperCase(), result.model].filter(Boolean).join(" · ")}</p>
        <div className="mt-auto grid grid-cols-2 gap-3">
          <Button variant="outline" onClick={() => setOpen(true)}><ExpandIcon />Expand</Button>
          <a className={buttonVariants({ variant: "outline" })} href={result.src} download={`image.${result.format}`}><DownloadIcon />Download</a>
        </div>
        <Dialog open={open} onOpenChange={setOpen}><DialogContent className="sm:max-w-5xl"><DialogHeader><DialogTitle>Generated image</DialogTitle></DialogHeader><img className="max-h-[75vh] w-full object-contain" src={result.src} alt="Expanded result" /></DialogContent></Dialog>
      </> : <div className="flex min-h-64 flex-1 flex-col items-center justify-center gap-3 rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground"><ImageIcon className="size-8" />{busy ? "Generating image…" : "Your generated image will appear here."}</div>}
    </div></CardContent>
  </Card>
}

function StudioHeading() {
  return <div className="flex items-center justify-between"><h1 className="text-2xl font-semibold tracking-tight">Images</h1><Link className={buttonVariants({ variant: "outline" })} to={aiPagePaths.imagesGuide}><CodeXmlIcon />API Guide</Link></div>
}

export function ImagesSkeleton({ guide }: { guide: boolean }) {
  if (guide) return <DashboardPage spacing="normal" width="default"><Skeleton className="h-5 w-20" /><h1 className="text-2xl font-semibold tracking-tight">Images API Guide</h1><Card><CardHeader><Skeleton className="h-7 w-48" /></CardHeader><CardContent><div className="grid gap-4"><Skeleton className="h-9" /><Skeleton className="h-24" /><Skeleton className="h-9 w-48" /><Skeleton className="h-72" />{[1, 2, 3].map(i => <Skeleton key={i} className="h-8" />)}</div></CardContent></Card></DashboardPage>
  return <DashboardPage spacing="normal" width="default"><StudioHeading /><div className="grid gap-4 lg:grid-cols-2"><Card><CardHeader><CardTitle variant="icon"><SlidersHorizontalIcon className="size-5" />Image studio</CardTitle></CardHeader><CardContent><div className="grid gap-4"><Skeleton className="h-14" /><Skeleton className="h-14" /><Skeleton className="h-40" /><Skeleton className="h-14" /><div className="grid grid-cols-2 gap-3"><Skeleton className="h-14" /><Skeleton className="h-14" /></div><Skeleton className="h-5 w-40" /><Skeleton className="h-9" /></div></CardContent></Card><ImageResult busy={false} /></div></DashboardPage>
}

export function ImagesView({ guide = false }: { guide?: boolean }) {
  const { workspaceId } = useDashboardApi()
  return <WorkspaceImages key={workspaceId} guide={guide} />
}

function WorkspaceImages({ guide }: { guide: boolean }) {
  const { apiFetch } = useDashboardApi()
  const { data, error, mutate, isValidating } = useSWR<{ apiKeys: ApiKey[] }>(guide ? null : "/api/admin/endpoint-key")
  const [settings, setSettings] = useState(initialSettings)
  const [keyId, setKeyId] = useState("")
  const [result, setResult] = useState<Result>()
  const [failure, setFailure] = useState("")
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  if (guide) return <ImagesGuide settings={settings} />
  if (!data && error) return <LoadError title="Gateway keys unavailable" error={error} retrying={isValidating} onRetry={() => void mutate()} />
  if (!data) return <ImagesSkeleton guide={false} />
  const keys = data.apiKeys.filter(key => key.key)
  const selected = keys.length === 1 ? keys[0] : keys.find(key => key.id === keyId)
  function change(field: keyof ImageSettings) {
    return (value: string) => setSettings(previous => ({ ...previous, [field]: value }))
  }
  async function generate() {
    if (pending.current || !selected || !settings.prompt.trim()) return
    pending.current = true
    setBusy(true)
    setFailure("")
    try {
      const response = await apiFetch<ImageResponse>(imagePath, {
        method: "POST", headers: { authorization: `Bearer ${selected.key}`, "content-type": "application/json" },
        body: JSON.stringify({ ...settings, prompt: settings.prompt.trim() }),
      })
      const bytes = response.data?.[0]?.b64_json
      const format = response.output_format ?? settings.output_format
      if (!bytes || !Object.hasOwn(formats, format)) throw new Error("The provider did not return a supported image.")
      setResult({ src: `data:image/${format};base64,${bytes}`, format, model: settings.model, size: response.size ?? (settings.size === "auto" ? undefined : settings.size) })
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : "Image generation failed.")
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  return <DashboardPage spacing="normal" width="default">
    <StudioHeading />
    <div className="grid gap-4 lg:grid-cols-2">
      <Card><CardHeader><CardTitle variant="icon"><SlidersHorizontalIcon className="size-5" />Image studio</CardTitle></CardHeader>
        <CardContent className="flex flex-1"><div className="flex min-w-0 flex-1 flex-col gap-4">
          {keys.length > 0 ? <Choice label="Gateway key" value={selected?.id ?? ""} options={Object.fromEntries(keys.map(key => [key.id, key.name]))} change={setKeyId} /> : <p className="text-sm">Create a gateway key in <Link className="underline" to={aiPagePaths.endpoint}>Endpoint &amp; Key</Link> to generate images.</p>}
          <Choice label="Model" value={settings.model} options={models} change={change("model")} />
          <FormField label="Prompt"><Textarea aria-label="Prompt" maxLength={32000} className="min-h-28" placeholder="Describe the image you want to create…" value={settings.prompt} onChange={event => change("prompt")(event.target.value)} /></FormField>
          <Choice label="Size" value={settings.size} options={sizes} change={change("size")} />
          <div className="grid grid-cols-2 gap-3"><Choice label="Quality" value={settings.quality} options={{ auto: "Auto", low: "Low", medium: "Medium", high: "High" }} change={change("quality")} /><Choice label="Format" value={settings.output_format} options={formats} change={change("output_format")} /></div>
          <details className="group space-y-3"><summary className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground"><ChevronRightIcon className="size-4 group-open:rotate-90" />Advanced settings</summary><Choice label="Background" value={settings.background} options={{ auto: "Auto", opaque: "Opaque" }} change={change("background")} /></details>
          {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}
          <Button className="mt-auto w-full" disabled={busy || !selected || !settings.prompt.trim()} onClick={() => void generate()}><SparklesIcon />{busy ? "Generating…" : "Generate"}</Button>
        </div></CardContent>
      </Card>
      <ImageResult result={result} busy={busy} />
    </div>
  </DashboardPage>
}
