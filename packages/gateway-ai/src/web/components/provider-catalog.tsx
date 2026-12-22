import { ArrowLeftIcon, ArrowRightIcon, Link2Icon, SearchIcon } from "lucide-react"
import { useId, useState, type Dispatch, type ReactNode, type SetStateAction } from "react"
import useSWR from "swr"
import { toast } from "sonner"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import type { CatalogReview } from "../../contracts/catalog"
import { Badge } from "@rawroute/ui/badge"
import { LoadingSpinner } from "@rawroute/ui/loading-spinner"
import { Button } from "@rawroute/ui/button"
import { Checkbox } from "@rawroute/ui/checkbox"
import { Input } from "@rawroute/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { ConfirmAction } from "@rawroute/ui/resource-feedback"

type Catalog = { providers: { id: string; name: string; count: number }[]; link: { providerId: string; autoEnable: boolean; autoDelete?: boolean; lastSyncedAt: string } | null }
function SearchPanel({ label, placeholder, search, onSearch, children }: {
  label: string
  placeholder: string
  search: string
  onSearch: (value: string) => void
  children: ReactNode
}) {
  return <div className="min-w-0 overflow-hidden rounded-lg border">
    <div className="p-1 pb-0">
      <div className="relative flex h-8 items-center rounded-lg border border-input/30 bg-input/30">
        <SearchIcon className="pointer-events-none absolute left-2 size-4 opacity-50" />
        <Input aria-label={label} placeholder={placeholder} value={search} onChange={event => onSearch(event.target.value)} variant="inline" inset="icon" />
      </div>
    </div>
    <div className="h-[min(18rem,45svh)] overflow-y-auto overscroll-contain p-1">{children}</div>
  </div>
}

function GroupTitle({ title, count }: { title: string; count: number }) {
  return <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">{title} ({count})</div>
}

const groups = [
  ["matched", "Matched"],
  ["added", "New"],
  ["conflicts", "Skipped"],
  ["custom", "Custom"],
  ["unlisted", "Not listed"],
] as const

function ReviewHeader({ providerName, autoEnable, autoDelete }: { providerName: string; autoEnable: boolean; autoDelete: boolean }) {
  return <DialogHeader>
  <DialogTitle>Review changes</DialogTitle>
  <DialogDescription>Review the {providerName} catalog. {autoEnable ? "New models will be enabled." : "New models will start disabled."}{autoDelete ? " Disabled models removed from the catalog will be deleted on sync." : ""}</DialogDescription>
</DialogHeader>
}

function ReviewModels({ review }: { review: CatalogReview }) {
  const [query, setQuery] = useState("")
  const search = query.toLowerCase().trim()
  const sections = groups.map(([key, title]) => ({
    key, title,
    rows: review[key].filter(row => [row.name, row.upstreamId, row.gatewayId].some(value => value?.toLowerCase().includes(search))),
  })).filter(section => section.rows.length)
  return <section aria-label="Catalog review" className="grid min-w-0 gap-3">
    <div className="flex flex-wrap gap-2">
      {groups.map(([key, title]) => review[key].length > 0 && <Badge key={key} variant={key === "conflicts" ? "destructive" : "secondary"}>{review[key].length} {title.toLowerCase()}</Badge>)}
    </div>
    <SearchPanel label="Search reviewed models" placeholder="Search model name or ID..." search={query} onSearch={setQuery}>
      {sections.map(({ key, title, rows }) => <div key={key} role="group" aria-label={title}>
        <GroupTitle title={title} count={rows.length} />
        {rows.map(row => <div key={row.gatewayId ?? row.upstreamId} className="grid gap-0.5 px-2 py-2">
          <span className="break-words font-medium">{row.name}</span>
          <span className="flex flex-wrap items-center gap-1 break-all font-mono text-xs text-muted-foreground">
            {row.upstreamId}{row.gatewayId && <><ArrowRightIcon className="size-3" aria-label="maps to" />{row.gatewayId}</>}
          </span>
          {row.reason && <span className="text-xs text-destructive">{row.reason}</span>}
        </div>)}
      </div>)}
      {!sections.length && <p className="p-3 text-center text-muted-foreground">No matching models.</p>}
    </SearchPanel>
  </section>
}

function CatalogPicker({ providers, search, setSearch, selected, setSelected, pending }: {
  providers: Catalog["providers"]
  search: string
  setSearch: (value: string) => void
  selected: string
  setSelected: (id: string) => void
  pending: boolean
}) {
  const selectorId = useId()
  const options = providers.filter(item => `${item.name} ${item.id}`.toLowerCase().includes(search.trim().toLowerCase()))
  return <SearchPanel label="Search catalog providers" placeholder="Search provider name or ID..." search={search} onSearch={setSearch}>
    <div role="group" aria-label="Catalog providers">
      <GroupTitle title="Providers" count={options.length} />
      {options.map(item => {
        const id = selectorId + encodeURIComponent(item.id)
        return <label key={item.id} htmlFor={id} className="flex cursor-pointer items-center gap-3 rounded-sm px-2 py-1.5 text-sm hover:bg-muted focus-within:bg-muted has-disabled:cursor-not-allowed has-disabled:opacity-50">
          <span className="min-w-0 flex-1">
            <span className="break-words font-medium">{item.name}</span>
            {item.name !== item.id && <span className="block break-all font-mono text-xs text-muted-foreground">{item.id}</span>}
          </span>
          <span className="text-xs text-muted-foreground">{item.count} {item.count === 1 ? "model" : "models"}</span>
          <Checkbox id={id} aria-label={item.name} disabled={pending} checked={selected === item.id} onCheckedChange={checked => setSelected(checked ? item.id : "")} />
        </label>
      })}
      {!options.length && <p className="p-3 text-center text-muted-foreground">{providers.length ? "No matching providers." : "Catalog unavailable. Try again later."}</p>}
    </div>
  </SearchPanel>
}

function successMessage(input: Record<string, unknown>, result: { deleted?: number }) {
  const deleted = result.deleted ?? 0
  if (input.action === "unlink") return "Catalog unlinked"
  if (input.action === "settings") return "Catalog settings saved"
  if (input.action === "sync") return deleted ? `Catalog synced, removed ${deleted} unlisted ${deleted === 1 ? "model" : "models"}` : "Catalog synced"
  if (input.action === "prune") return deleted ? `Removed ${deleted} unlisted ${deleted === 1 ? "model" : "models"}` : "No unlisted disabled models to remove"
  return "Catalog updated"
}

function CatalogSettingsDialog({ open, setOpen, autoEnable, setAutoEnable, autoDelete, setAutoDelete, pending, message, onSave }: {
  open: boolean
  setOpen: (open: boolean) => void
  autoEnable: boolean
  setAutoEnable: Dispatch<SetStateAction<boolean>>
  autoDelete: boolean
  setAutoDelete: Dispatch<SetStateAction<boolean>>
  pending: boolean
  message: string | null
  onSave: () => void
}) {
  return <Dialog open={open} onOpenChange={value => { if (!pending) setOpen(value) }}>
    <DialogContent showCloseButton={!pending}>
      <DialogHeader>
        <DialogTitle>Catalog settings</DialogTitle>
        <DialogDescription>Choose how linked models update when the catalog syncs.</DialogDescription>
      </DialogHeader>
      <div className="grid gap-3">
        <label className="flex items-start gap-2 text-sm">
          <Checkbox aria-label="Enable new models automatically" disabled={pending} checked={autoEnable} onCheckedChange={setAutoEnable} />
          <span className="grid gap-1"><span className="font-medium">Enable new models automatically</span><span className="text-muted-foreground">New catalog models start enabled.</span></span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <Checkbox aria-label="Auto-delete disabled models removed from catalog" disabled={pending} checked={autoDelete} onCheckedChange={setAutoDelete} />
          <span className="grid gap-1"><span className="font-medium">Auto-delete disabled models removed from catalog</span><span className="text-muted-foreground">Removes disabled linked models no longer in the catalog on sync. Models used by aliases, combos, or shares are kept.</span></span>
        </label>
      </div>
      {message && <p role="alert" className="text-sm text-destructive">{message}</p>}
      <DialogFooter>
        <Button variant="outline" disabled={pending} onClick={() => setOpen(false)}>Cancel</Button>
        <Button disabled={pending} onClick={onSave}>{pending ? <LoadingSpinner /> : null}Save settings</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

function useCatalog(providerId: string, refresh: () => Promise<unknown>) {
  const { fetcher, apiPost } = useDashboardApi()
  const key = `/api/admin/providers/${encodeURIComponent(providerId)}/catalog`
  const { data, error, mutate } = useSWR<Catalog>(key, fetcher, { revalidateOnFocus: false })
  const [open, setOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [selected, setSelected] = useState("")
  const [autoEnable, setAutoEnable] = useState(false)
  const [autoDelete, setAutoDelete] = useState(false)
  const [review, setReview] = useState<CatalogReview | null>(null)
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  async function action(input: Record<string, unknown>) {
    setPending(true); setMessage(null)
    try {
      const result = await apiPost<{ review: CatalogReview; deleted?: number }>(key, input)
      if (input.action === "preview") setReview(result.review)
      else { await Promise.all([mutate(), refresh()]); setOpen(false); setSettingsOpen(false); setReview(null); toast.success(successMessage(input, result)) }
      return true
    } catch (cause) { const text = cause instanceof Error ? cause.message : "Catalog request failed"; setMessage(text); toast.error(text); return false }
    finally { setPending(false) }
  }
  return { data, error, open, setOpen, settingsOpen, setSettingsOpen, search, setSearch, selected, setSelected, autoEnable, setAutoEnable, autoDelete, setAutoDelete, review, setReview, pending, message, setMessage, action }
}

export function ProviderCatalog({ providerId, refresh }: { providerId: string; refresh: () => Promise<unknown> }) {
  const { data, error, open, setOpen, settingsOpen, setSettingsOpen, search, setSearch, selected, setSelected, autoEnable, setAutoEnable, autoDelete, setAutoDelete, review, setReview, pending, message, setMessage, action } = useCatalog(providerId, refresh)
  const providerName = data?.providers.find(item => item.id === selected)?.name ?? selected
  return <>
    {data?.link ? <><Button variant="outline" disabled={pending} onClick={() => void action({ action: "sync" })}>Sync catalog</Button><Button variant="outline" onClick={() => { setSelected(data.link!.providerId); setAutoEnable(data.link!.autoEnable); setAutoDelete(data.link!.autoDelete ?? false); setReview(null); setSearch(""); setMessage(null); setOpen(true) }}>Change catalog</Button><Button variant="outline" onClick={() => { setAutoEnable(data.link!.autoEnable); setAutoDelete(data.link!.autoDelete ?? false); setMessage(null); setSettingsOpen(true) }}>Catalog settings</Button><ConfirmAction title="Remove unlisted models?" description="Deletes disabled linked models that are no longer in the catalog. Models used by aliases, combos, or shares are kept." buttonLabel="Remove unlisted" size="default" pending={pending} onConfirm={() => action({ action: "prune" })} /><ConfirmAction title="Unlink catalog?" description="Linked models will become custom models and keep their settings." buttonLabel="Unlink" size="default" pending={pending} onConfirm={() => action({ action: "unlink" })} /></> : <Button variant="outline" disabled={!data} onClick={() => { setSelected(""); setAutoEnable(false); setAutoDelete(false); setReview(null); setSearch(""); setMessage(null); setOpen(true) }}><Link2Icon aria-hidden="true" />Link catalog</Button>}
    {error && <span role="alert" className="text-sm text-destructive">Catalog unavailable</span>}
    <Dialog open={open} onOpenChange={value => { if (!pending) setOpen(value) }}>
      <DialogContent showCloseButton={!pending}>
        {review ? <>
          <ReviewHeader providerName={providerName} autoEnable={autoEnable} autoDelete={autoDelete} />
          <ReviewModels review={review} />
        </> : <>
          <DialogHeader>
            <DialogTitle>{data?.link ? "Change catalog" : "Link catalog"}</DialogTitle>
            <DialogDescription>Choose one provider from models.dev.</DialogDescription>
          </DialogHeader>
          <CatalogPicker providers={data?.providers ?? []} search={search} setSearch={setSearch} selected={selected} setSelected={setSelected} pending={pending} />
          <div className="grid gap-2">
            <label className="flex items-center gap-2 text-sm"><Checkbox aria-label="Enable new models automatically" disabled={pending} checked={autoEnable} onCheckedChange={setAutoEnable} />Enable new models automatically</label>
            <label className="flex items-center gap-2 text-sm"><Checkbox aria-label="Auto-delete disabled models removed from catalog" disabled={pending} checked={autoDelete} onCheckedChange={setAutoDelete} />Auto-delete disabled models removed from catalog</label>
          </div>
        </>}
        {message && <p role="alert" className="text-sm text-destructive">{message}</p>}
        <DialogFooter>
          {review ? <>
            <Button variant="outline" disabled={pending} onClick={() => { setReview(null); setMessage(null) }}><ArrowLeftIcon />Back</Button>
            <Button disabled={pending} onClick={() => void action({ action: "link", providerId: selected, autoEnable, autoDelete })}>{pending ? <LoadingSpinner /> : <Link2Icon />}Link catalog</Button>
          </> : <>
            <Button variant="outline" disabled={pending} onClick={() => setOpen(false)}>Cancel</Button>
            <Button disabled={!selected || pending} onClick={() => void action({ action: "preview", providerId: selected, autoEnable, autoDelete })}>Review changes{pending ? <LoadingSpinner /> : <ArrowRightIcon />}</Button>
          </>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <CatalogSettingsDialog open={settingsOpen} setOpen={setSettingsOpen} autoEnable={autoEnable} setAutoEnable={setAutoEnable} autoDelete={autoDelete} setAutoDelete={setAutoDelete} pending={pending} message={message} onSave={() => void action({ action: "settings", autoEnable, autoDelete })} />
  </>
}
