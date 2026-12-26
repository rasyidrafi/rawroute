import { memo, useEffect, useState } from "react"
import { CheckIcon, ChevronsUpDownIcon, SearchIcon } from "lucide-react"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { formatModelRate } from "../../contracts/usage-display"
import { Badge } from "@rawroute/ui/badge"
import { Button } from "@rawroute/ui/button"
import { EmptyState } from "@rawroute/ui/empty-state"
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from "@rawroute/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@rawroute/ui/popover"
import { Skeleton } from "@rawroute/ui/skeleton"
import type { CanonicalModelSummary } from "../../contracts/domain"
function formatCanonicalRate(v:number|undefined){return v==null?"Not provided":formatModelRate(v)}
export function CanonicalModelPicker({ canonicalModel, canonicalModelId, linkedName, loadingPreview, setCanonicalModel, fixed = false }: {
  canonicalModel: CanonicalModelSummary | null
  canonicalModelId: string
  linkedName?: string
  loadingPreview?: boolean
  setCanonicalModel: (model: CanonicalModelSummary | null) => void
  fixed?: boolean
}) {
  const { apiFetch } = useDashboardApi()
  const catalog = useCanonicalModelCatalog(apiFetch)
  if (fixed) return <div className="flex flex-col gap-4">
    <div className="space-y-2">
      <div className="text-sm font-medium">Canonical upstream</div>
      <div className="text-xs text-muted-foreground">Fixed to the matched models.dev catalog model. Identity and pricing follow the catalog.</div>
      <div className="flex min-h-10 w-full items-center justify-between rounded-md border bg-muted/20 px-3 py-2 text-left">
        <span className="min-w-0">
          <span className="block truncate font-medium">{canonicalModel?.name || linkedName || canonicalModelId}</span>
          <span className="block truncate text-xs text-muted-foreground">{canonicalModelId}</span>
        </span>
        <Badge variant="secondary">Fixed link</Badge>
      </div>
    </div>
    {canonicalModel ? <CanonicalModelPreview model={canonicalModel} /> : loadingPreview ? <CanonicalPreviewSkeleton /> : null}
  </div>
  return <div className="flex flex-col gap-4">
    <div className="space-y-2">
      <div className="text-sm font-medium">Canonical upstream</div>
      <div className="text-xs text-muted-foreground">Select a models.dev reference. Edit local rates in Pricing.</div>
      <Popover open={catalog.open} onOpenChange={catalog.onOpenChange}>
        <PopoverTrigger render={<Button variant="outline" size="picker" className="min-h-10 w-full justify-between text-left"><span className="min-w-0"><span className="block truncate font-medium">{canonicalModel?.name || linkedName || canonicalModelId || "Select pricing reference model"}</span><span className="block truncate text-xs text-muted-foreground">{canonicalModelId || "Search model ID, name, or provider"}</span></span><ChevronsUpDownIcon className="size-4 shrink-0 opacity-50" /></Button>} />
        <PopoverContent side="bottom" align="start" sideOffset={6} padding="none" className="w-(--anchor-width) min-w-0 max-w-[calc(100vw-2rem)] overflow-hidden">
          <div className="flex h-72 max-h-[calc(100vh-8rem)] min-h-0">
            <Command variant="embedded" className="min-h-0 flex-1" shouldFilter={false}>
              <CommandInput placeholder="Search model ID, name, or provider..." value={catalog.search} onValueChange={catalog.onSearchChange} />
              <CommandList variant="padded" className="max-h-none min-h-0 flex-1 overscroll-contain overflow-y-auto">
                <CommandItem value="clear-canonical" onSelect={() => { setCanonicalModel(null); catalog.onSearchChange(""); catalog.onOpenChange(false) }}>Clear canonical link</CommandItem>
                <CanonicalModelResults catalog={catalog} selectedModelId={canonicalModelId} onSelect={(model) => { setCanonicalModel(model);  catalog.onSearchChange(""); catalog.onOpenChange(false) }} />
              </CommandList>
            </Command>
          </div>
        </PopoverContent>
      </Popover>
    </div>
    {canonicalModel ? <CanonicalModelPreview model={canonicalModel} /> : loadingPreview ? <CanonicalPreviewSkeleton /> : null}
  </div>
}

export function CanonicalPreviewSkeleton() {
  return <div className="rounded-lg border bg-muted/20 p-3" aria-busy="true" aria-label="Loading linked model details">
    <div className="flex items-start justify-between gap-3"><div className="grid gap-1"><Skeleton className="h-4 w-32" /><Skeleton className="h-3 w-40" /></div><Skeleton className="h-5 w-16" /></div>
    <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">{["Input", "Output", "Cache read", "Cache creation"].map(label => <div key={label} className="text-xs text-muted-foreground">{label}<Skeleton className="h-4 w-12" /></div>)}</div>
    <Skeleton className="mt-2 h-4 w-40" />
  </div>
}

type CanonicalModelCatalog = ReturnType<typeof useCanonicalModelCatalog>

function useCanonicalModelCatalog(apiFetch: ReturnType<typeof useDashboardApi>["apiFetch"]) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [debouncedSearch, setDebouncedSearch] = useState("")
  const [models, setModels] = useState<CanonicalModelSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    if (search.trim() === debouncedSearch) return
    const timer = setTimeout(() => {
      setLoading(true)
      setError(null)
      setDebouncedSearch(search.trim())
    }, 250)
    return () => clearTimeout(timer)
  }, [open, search, debouncedSearch])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const query = new URLSearchParams({ catalog: "models.dev", q: debouncedSearch, limit: "100" })
    void apiFetch<{ models: CanonicalModelSummary[] }>(`/api/admin/model-pricing?${query}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setModels(Array.isArray(result.models) ? result.models : []) })
      .catch((cause) => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Unable to load pricing reference models") })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [debouncedSearch, open, apiFetch])

  function onOpenChange(nextOpen: boolean) {
    setOpen(nextOpen)
    if (nextOpen) {
      setLoading(true)
      setError(null)
      setDebouncedSearch(search.trim())
    }
  }

  function onSearchChange(value: string) {
    setSearch(value)
  }

  return { open, search, models, loading: loading || search.trim() !== debouncedSearch, error, onOpenChange, onSearchChange }
}

function CanonicalModelResults({ catalog, selectedModelId, onSelect }: { catalog: CanonicalModelCatalog; selectedModelId: string; onSelect: (model: CanonicalModelSummary) => void }) {
  if (catalog.loading) return (
    <CommandGroup heading="Pricing reference models" variant="flush" aria-busy="true" aria-label="Loading pricing reference models">
      {Array.from({ length: 2 }, (_, index) => (
        <div key={index} className="flex flex-col gap-2 rounded-md px-3 py-3" aria-hidden="true">
          <Skeleton className="h-4 w-40 max-w-full" />
          <Skeleton className="h-3 w-56 max-w-full" />
          <div className="mt-1 flex flex-wrap gap-3">
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-3 w-24" />
          </div>
        </div>
      ))}
    </CommandGroup>
  )
  if (catalog.error) return <div role="alert" className="px-3 py-2 text-sm text-destructive">{catalog.error}</div>
  if (!catalog.models.length) return <EmptyState title={catalog.search.trim() ? "No pricing reference models match your search" : "No pricing reference models available"} description={catalog.search.trim() ? `Try another search for "${catalog.search.trim()}".` : "The pricing reference model catalog has no results to show."} icon={SearchIcon} variant="compact" treatment="embedded" />
  return <CommandGroup heading={`Pricing reference models (${catalog.models.length})`} variant="flush">{catalog.models.map((model) => <CommandItem key={model.id} value={`${model.name} ${model.id} ${model.provider}`} variant="detail" onSelect={() => onSelect(model)}><div className="min-w-0 flex-1"><div className="truncate font-medium">{model.name}</div><div className="truncate text-xs text-muted-foreground">{model.id} · {model.provider}</div><div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-caption text-muted-foreground"><span>Input {formatCanonicalRate(model.pricingInput?.pricing?.inputMicrosPerMillion)}</span><span>Output {formatCanonicalRate(model.pricingInput?.pricing?.outputMicrosPerMillion)}</span><span>Cache read {formatCanonicalRate(model.pricingInput?.pricing?.cacheReadMicrosPerMillion)}</span></div></div>{selectedModelId === model.id && <CheckIcon className="mt-1 size-4 text-primary" />}</CommandItem>)}</CommandGroup>
}

const CanonicalModelPreview = memo(function CanonicalModelPreview({ model }: { model: CanonicalModelSummary }) {
  return <div className="flex-1 rounded-lg border bg-muted/20 p-3"><div className="flex items-start justify-between gap-3"><div className="min-w-0"><div className="truncate text-sm font-medium">{model.name}</div><div className="truncate text-xs text-muted-foreground">{model.id} · {model.provider}</div></div><Badge variant="secondary">models.dev</Badge></div><div className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4"><div><div className="text-muted-foreground">Input</div><div className="font-medium">{formatCanonicalRate(model.pricingInput?.pricing?.inputMicrosPerMillion)}</div></div><div><div className="text-muted-foreground">Output</div><div className="font-medium">{formatCanonicalRate(model.pricingInput?.pricing?.outputMicrosPerMillion)}</div></div><div><div className="text-muted-foreground">Cache read</div><div className="font-medium">{formatCanonicalRate(model.pricingInput?.pricing?.cacheReadMicrosPerMillion)}</div></div><div><div className="text-muted-foreground">Cache creation</div><div className="font-medium">{formatCanonicalRate(model.pricingInput?.pricing?.cacheCreationMicrosPerMillion)}</div></div></div>{model.contextLimit && <div className="mt-2 text-xs text-muted-foreground">Context limit: {model.contextLimit.toLocaleString()} tokens</div>}</div>
})
