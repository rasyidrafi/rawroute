import { Link } from "react-router"
import { ArrowUpRightIcon, ChevronDownIcon, ChevronRightIcon, PencilIcon, PlusIcon, RefreshCwIcon, SaveIcon, Trash2Icon, XIcon } from "lucide-react"
import { useState } from "react"
import useSWR from "swr"
import { toast } from "sonner"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Button, buttonVariants } from "@rawroute/ui/button"
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@rawroute/ui/card"
import { Checkbox } from "@rawroute/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { Input } from "@rawroute/ui/input"
import { ConfirmAction } from "@rawroute/ui/resource-feedback"
import { TableBody, TableCell, TableHead, TableRow } from "@rawroute/ui/table"
import type { Model, ModelPricingGroup, PricingJob } from "../../contracts/domain"
import type { ModelEditorList } from "../../contracts/model-editor"
import { formatCost } from "../../contracts/usage-display"
import { modelsPerPage, ModelPagination, ModelsTable, ModelsToolbar } from "./routing-table-layout"
import { providerPagePath } from "../../contracts/pages"
import { BulkModelEditor } from "./bulk-model-editor"

function ModelRow({ model, provider, price, checked, onSelect }: { model: Model; provider: string; price: ModelEditorList["prices"][string] | undefined; checked: boolean; onSelect: () => void }) {
  const id = model.gatewayModelId || model.id
  const rates = price ? `${formatCost(price.inputMicrosPerMillion)} / ${formatCost(price.outputMicrosPerMillion)}` : "Not priced"
  return <TableRow><TableCell><Checkbox aria-label={`Select ${provider} ${model.name}`} checked={checked} onCheckedChange={onSelect} /></TableCell>
    <TableCell className="whitespace-normal wrap-anywhere"><span className="font-medium">{model.name}</span><div className="text-xs text-muted-foreground">{provider}</div><div className="text-xs text-muted-foreground sm:hidden">{id} · {rates}{price && " per 1M"}</div></TableCell>
    <TableCell className="hidden whitespace-normal wrap-anywhere sm:table-cell">{id}</TableCell><TableCell className="hidden whitespace-normal sm:table-cell">{rates}</TableCell>
    <TableCell className="text-right"><Link className={buttonVariants({ size: "icon-sm", variant: "outline" })} aria-label={`Open provider for ${model.name} in a new tab`} title={`Open ${provider} in a new tab`} to={providerPagePath(model.providerId)} target="_blank" rel="noopener noreferrer"><ArrowUpRightIcon /></Link></TableCell></TableRow>
}

function ModelGroup({ group, models, total, visible, searching, rows, edit, remove }: { group?: ModelPricingGroup; models: Model[]; total: number; visible: boolean; searching: boolean; rows: (models: Model[]) => React.ReactNode; edit: (group: ModelPricingGroup) => void; remove: (group: ModelPricingGroup) => Promise<boolean> }) {
  const [collapsed, setCollapsed] = useState(false)
  if (!visible) return null
  const expanded = searching || !collapsed
  const name = group?.name ?? "Ungrouped"
  return <TableBody aria-label={name}><TableRow variant="group"><TableHead scope="rowgroup" colSpan={5}><div className="flex items-center justify-between gap-2">
    <button type="button" className="flex min-w-0 items-center gap-2 py-2 text-left" aria-expanded={expanded} disabled={searching} onClick={() => setCollapsed(!collapsed)}>{expanded ? <ChevronDownIcon className="size-4 shrink-0" /> : <ChevronRightIcon className="size-4 shrink-0" />}<span className="whitespace-normal wrap-anywhere">{name}</span><span className="text-xs text-muted-foreground">{total}</span></button>
    {group && <div className="flex shrink-0 gap-1"><Button size="icon-sm" variant="ghost" aria-label={`Edit group ${name}`} title={`Edit group ${name}`} onClick={() => edit(group)}><PencilIcon /></Button>{group.kind === "custom" && <ConfirmAction title={`Delete ${name}?`} description="Models and their prices are not affected." pending={false} onConfirm={() => remove(group)}><Trash2Icon /></ConfirmAction>}</div>}
  </div></TableHead></TableRow>{expanded && (models.length ? rows(models) : <TableRow><TableCell colSpan={5} tone="muted">{group ? "No models in this group." : "No ungrouped models."}</TableCell></TableRow>)}</TableBody>
}

export function RoutingModels({ data, refresh }: { data: ModelEditorList; refresh: () => Promise<unknown> }) {
  const { fetcher, apiPost } = useDashboardApi()
  const { data: history, error: historyError, mutate: retryHistory } = useSWR<{ jobs: PricingJob[] }>("/api/admin/model-pricing/jobs", fetcher, { refreshInterval: 3000 })
  const [requestedPage, setPage] = useState(0)
  const [group, setGroup] = useState<ModelPricingGroup | "new" | null>(null)
  const [name, setName] = useState("")
  const [selected, setSelected] = useState<string[]>([])
  const [pending, setPending] = useState(false)
  const [search, setSearch] = useState("")
  const [bulkSelected, setBulkSelected] = useState<string[]>([])
  const [bulkModels, setBulkModels] = useState<Model[] | null>(null)
  const bulkIds = new Set(bulkSelected)
  const providers = new Map(data.providers.map(provider => [provider.id, provider]))
  const query = search.trim().toLowerCase()
  const visibleModels = data.models.filter(model => !query || [model.name, model.gatewayModelId, model.id, providers.get(model.providerId)?.name].some(value => value?.toLowerCase().includes(query)))
  const selectedIds = new Set(selected)
  const groupIds = new Set(group && group !== "new" ? group.memberModelIds : [])
  const assigned = new Set(data.groups.flatMap(item => item.memberModelIds))
  const groups = [...data.groups.map(group => ({ group, models: visibleModels.filter(model => group.memberModelIds.includes(model.id)) })), { group: undefined, models: visibleModels.filter(model => !assigned.has(model.id)) }]
  const total = groups.reduce((count, section) => count + section.models.length, 0)
  const page = Math.min(requestedPage, Math.max(0, Math.ceil(total / modelsPerPage) - 1))
  const start = page * modelsPerPage
  let offset = 0
  const sections = groups.map(section => {
    const from = start - offset
    offset += section.models.length
    return { ...section, total: section.models.length, models: section.models.slice(Math.max(0, from), Math.max(0, from + modelsPerPage)) }
  })
  const openGroup = (item: ModelPricingGroup | "new") => { setGroup(item); setName(item === "new" ? "" : item.name); setSelected(item === "new" ? [] : item.memberModelIds) }
  const saveGroup = async () => {
    setPending(true)
    try { await apiPost("/api/admin/model-pricing", group === "new" ? { action: "create-group", name, modelIds: selected } : { action: "update-group", groupId: group?.id, name, modelIds: selected }); await refresh(); setGroup(null) }
    catch (error) { toast.error(error instanceof Error ? error.message : "Unable to save group") }
    finally { setPending(false) }
  }
  const removeGroup = async (item: ModelPricingGroup) => {
    try { await apiPost("/api/admin/model-pricing", { action: "delete-group", groupId: item.id }); await refresh(); return true }
    catch (error) { toast.error(error instanceof Error ? error.message : "Unable to delete group"); return false }
  }
  const rows = (models: Model[]) => models.map(model => { const provider = providers.get(model.providerId); return provider && <ModelRow key={model.id} model={model} provider={provider.name} price={data.prices[model.id]} checked={bulkIds.has(model.id)} onSelect={() => setBulkSelected(current => bulkIds.has(model.id) ? current.filter(id => id !== model.id) : [...current, model.id])} /> })
  return <>
    <Card><CardHeader><CardTitle>Models</CardTitle><CardAction><Button onClick={() => openGroup("new")}><PlusIcon />New group</Button></CardAction></CardHeader><CardContent><ModelsToolbar>
      <Input aria-label="Search models and providers" placeholder="Search models and providers" value={search} onChange={event => { setSearch(event.target.value); setPage(0) }} />
      <Button variant="outline" disabled={data.models.filter(model => bulkIds.has(model.id)).length < 2} onClick={() => setBulkModels(data.models.filter(model => bulkIds.has(model.id)))}><PencilIcon />Edit selected ({bulkSelected.length})</Button>
    </ModelsToolbar><ModelsTable>
      {sections.map(section => <ModelGroup visible={Boolean(section.models.length || (!section.total && !query && page === 0))} key={section.group ? `group:${section.group.id}` : "ungrouped"} {...section} searching={Boolean(query)} rows={rows} edit={openGroup} remove={removeGroup} />)}
      {query && !visibleModels.length && <TableBody><TableRow><TableCell colSpan={5}>No matching models.</TableCell></TableRow></TableBody>}
    </ModelsTable><ModelPagination page={page} total={total} onPage={setPage} /></CardContent></Card>
    <Card><CardHeader><CardTitle>Repricing history</CardTitle></CardHeader><CardContent>{historyError ? <div role="alert" className="flex items-center gap-2 text-sm">Unable to load repricing history. <Button size="sm" variant="outline" onClick={() => void retryHistory()}><RefreshCwIcon />Retry</Button></div> : history?.jobs.length ? history.jobs.map(job => <div key={job.id} className="flex justify-between gap-2 text-sm"><span>{data.models.find(model => model.id === job.modelId)?.name || "Historical job"}</span><span>{job.status} {job.processedEvents}/{job.totalEvents}{job.error ? ` · ${job.error}` : ""}</span></div>) : <p className="text-sm text-muted-foreground">{history ? "No repricing history." : "Loading…"}</p>}</CardContent></Card>
    <Dialog open={Boolean(bulkModels)} onOpenChange={open => { if (!open) setBulkModels(null) }}><DialogContent>{bulkModels && <BulkModelEditor models={bulkModels} providers={data.providers} onCancel={() => setBulkModels(null)} onSaved={async () => { setBulkModels(null); setBulkSelected([]); await refresh() }} />}</DialogContent></Dialog>
    <Dialog open={Boolean(group)} onOpenChange={open => { if (!open && !pending) setGroup(null) }}><DialogContent><DialogHeader><DialogTitle>{group === "new" ? "New group" : "Edit group"}</DialogTitle><DialogDescription>Groups organize models; each model keeps its own pricing.</DialogDescription></DialogHeader><label className="space-y-2 text-sm">Group name<Input placeholder="Production models" value={name} onChange={event => setName(event.target.value)} /></label><div className="space-y-2">{data.models.filter(model => !assigned.has(model.id) || groupIds.has(model.id)).map(model => <label key={model.id} className="flex items-center gap-2 text-sm"><Checkbox checked={selectedIds.has(model.id)} onCheckedChange={() => setSelected(current => new Set(current).has(model.id) ? current.filter(id => id !== model.id) : [...current, model.id])} />{model.name} ({model.gatewayModelId})</label>)}</div><DialogFooter><Button variant="outline" onClick={() => setGroup(null)}><XIcon />Cancel</Button><Button disabled={pending || !name.trim()} onClick={() => void saveGroup()}><SaveIcon />Save</Button></DialogFooter></DialogContent></Dialog>
  </>
}
