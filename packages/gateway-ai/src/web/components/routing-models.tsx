import { CopyableGatewayId } from "./copyable-gateway-id"
import { Link } from "react-router"
import { ArrowUpRightIcon, ChevronDownIcon, ChevronRightIcon, PencilIcon, PlusIcon, SaveIcon, Trash2Icon, XIcon } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Button, buttonVariants } from "@rawroute/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@rawroute/ui/card"
import { Checkbox } from "@rawroute/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { Input } from "@rawroute/ui/input"
import { ConfirmAction } from "@rawroute/ui/resource-feedback"
import { TableBody, TableCell, TableHead, TableRow } from "@rawroute/ui/table"
import type { Model, ModelPricingGroup } from "../../contracts/domain"
import type { ModelEditorList } from "../../contracts/model-editor"
import { ModelPrice } from "./model-price"
import { modelsDescription, modelsPerPage, ModelPagination, ModelsTable, ModelsToolbar } from "./routing-table-layout"
import { providerPagePath } from "../../contracts/pages"
import { GroupMembershipPicker } from "./group-membership-picker"
import { BulkModelEditor } from "./bulk-model-editor"

function ModelRow({ model, provider, price, checked, onSelect }: { model: Model; provider: string; price: ModelEditorList["prices"][string] | undefined; checked: boolean; onSelect: () => void }) {
  const id = model.gatewayModelId || model.id
  return <TableRow><TableCell><Checkbox aria-label={`Select ${provider} ${model.name}`} checked={checked} onCheckedChange={onSelect} /></TableCell>
    <TableCell className="whitespace-normal wrap-anywhere"><span className="font-medium">{model.name}</span><div className="text-xs text-muted-foreground">{provider}</div><div className="text-xs text-muted-foreground sm:hidden"><CopyableGatewayId id={id} /><ModelPrice price={price} offer={model.linked?.followPricing && model.linked.listed ? model.linked.offer : undefined} />{price && " per 1M"}</div></TableCell>
    <TableCell className="hidden whitespace-normal wrap-anywhere sm:table-cell"><CopyableGatewayId id={id} /></TableCell><TableCell className="hidden whitespace-normal sm:table-cell"><ModelPrice price={price} offer={model.linked?.followPricing && model.linked.listed ? model.linked.offer : undefined} /></TableCell>
    <TableCell className="text-right"><Link className={buttonVariants({ size: "icon-sm", variant: "outline" })} aria-label={`Open provider for ${model.name} in a new tab`} title={`Open ${provider} in a new tab`} to={`${providerPagePath(model.providerId)}?${new URLSearchParams({ modelId: model.id })}`} target="_blank" rel="noopener noreferrer"><ArrowUpRightIcon /></Link></TableCell></TableRow>
}

function ModelGroup({ group, models, total, searching, rows, edit, remove }: { group?: ModelPricingGroup; models: Model[]; total: number; searching: boolean; rows: (models: Model[]) => React.ReactNode; edit: (group: ModelPricingGroup) => void; remove: (group: ModelPricingGroup) => Promise<boolean> }) {
  const [collapsed, setCollapsed] = useState(false)
  if (!models.length) return null
  const expanded = searching || !collapsed
  const name = group?.name ?? "Ungrouped"
  return <TableBody aria-label={name}><TableRow variant="group"><TableHead scope="rowgroup" colSpan={5}><div className="flex items-center justify-between gap-2">
    <button type="button" className="flex min-w-0 items-center gap-2 py-2 text-left" aria-expanded={expanded} disabled={searching} onClick={() => setCollapsed(!collapsed)}>{expanded ? <ChevronDownIcon className="size-4 shrink-0" /> : <ChevronRightIcon className="size-4 shrink-0" />}<span className="whitespace-normal wrap-anywhere">{name}</span><span className="text-xs text-muted-foreground">{total}</span></button>
    {group && <div className="flex shrink-0 gap-1"><Button size="icon-sm" variant="ghost" aria-label={`Edit group ${name}`} title={`Edit group ${name}`} onClick={() => edit(group)}><PencilIcon /></Button>{group.kind === "custom" && <ConfirmAction title={`Delete ${name}?`} description="Models and their prices are not affected." pending={false} onConfirm={() => remove(group)}><Trash2Icon /></ConfirmAction>}</div>}
  </div></TableHead></TableRow>{expanded && rows(models)}</TableBody>
}

export function RoutingModels({ data, refresh }: { data: ModelEditorList; refresh: () => Promise<unknown> }) {
  const { apiPost } = useDashboardApi()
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
  const models = data.models.filter(model => model.enabled)
  const selectedModels = models.filter(model => bulkIds.has(model.id))
  const query = search.trim().toLowerCase()
  const visibleModels = models.filter(model => !query || [model.name, model.gatewayModelId, model.id, providers.get(model.providerId)?.name].some(value => value?.toLowerCase().includes(query)))
  const selectedIds = new Set(selected)
  const groupIds = new Set(group && group !== "new" ? group.memberModelIds : [])
  const assigned = new Set(data.groups.flatMap(item => item.memberModelIds))
  const configuredIds = new Set(data.models.map(model => model.id))
  const emptyGroups = data.groups.filter(group => !group.memberModelIds.some(id => configuredIds.has(id)))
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
    try { await apiPost("/api/admin/model-pricing", group === "new" ? { action: "create-group", name, modelIds: selected } : { action: "update-group", groupId: group?.id, name, modelIds: selected }); await refresh(); setGroup(null); setPage(0) }
    catch (error) { toast.error(error instanceof Error ? error.message : "Unable to save group") }
    finally { setPending(false) }
  }
  const removeGroup = async (item: ModelPricingGroup) => {
    try { await apiPost("/api/admin/model-pricing", { action: "delete-group", groupId: item.id }); await refresh(); setPage(0); return true }
    catch (error) { toast.error(error instanceof Error ? error.message : "Unable to delete group"); return false }
  }
  const rows = (models: Model[]) => models.map(model => { const provider = providers.get(model.providerId); return provider && <ModelRow key={model.id} model={model} provider={provider.name} price={data.prices[model.id]} checked={bulkIds.has(model.id)} onSelect={() => setBulkSelected(current => bulkIds.has(model.id) ? current.filter(id => id !== model.id) : [...current, model.id])} /> })
  return <>
    <Card><CardHeader><CardTitle>Models</CardTitle><CardDescription>{modelsDescription}</CardDescription><CardAction><Button onClick={() => openGroup("new")}><PlusIcon />New group</Button></CardAction></CardHeader><CardContent><ModelsToolbar>
      <Input aria-label="Search models and providers" placeholder="Search models and providers" value={search} onChange={event => { setSearch(event.target.value); setPage(0) }} />
      <Button variant="outline" disabled={selectedModels.length < 2} onClick={() => setBulkModels(selectedModels)}><PencilIcon />Edit selected ({selectedModels.length})</Button>
    </ModelsToolbar><ModelsTable>
      {sections.map(section => <ModelGroup key={section.group ? `group:${section.group.id}` : "ungrouped"} {...section} searching={Boolean(query)} rows={rows} edit={openGroup} remove={removeGroup} />)}
      {query && !visibleModels.length && <TableBody><TableRow><TableCell colSpan={5}>No matching models.</TableCell></TableRow></TableBody>}
      {!query && !models.length && <TableBody><TableRow><TableCell colSpan={5} tone="muted">No models yet.</TableCell></TableRow></TableBody>}
    </ModelsTable><ModelPagination page={page} total={total} onPage={setPage} />
    {!query && emptyGroups.length > 0 && <details className="mt-4"><summary className="cursor-pointer text-sm font-medium">Empty groups ({emptyGroups.length})</summary><div className="mt-2 divide-y rounded-lg border">{emptyGroups.map(item => <div key={item.id} className="flex items-center justify-between gap-2 p-2"><span className="min-w-0 break-words text-sm">{item.name}</span><div className="flex shrink-0 gap-1"><Button size="icon-sm" variant="ghost" aria-label={`Edit group ${item.name}`} title={`Edit group ${item.name}`} onClick={() => openGroup(item)}><PencilIcon /></Button>{item.kind === "custom" && <ConfirmAction title={`Delete ${item.name}?`} description="Models and their prices are not affected." pending={false} onConfirm={() => removeGroup(item)}><Trash2Icon /></ConfirmAction>}</div></div>)}</div></details>}
    </CardContent></Card>
    <Dialog open={Boolean(bulkModels)} onOpenChange={open => { if (!open) setBulkModels(null) }}><DialogContent>{bulkModels && <BulkModelEditor models={bulkModels} providers={data.providers} onCancel={() => setBulkModels(null)} onSaved={async () => { setBulkModels(null); setBulkSelected([]); await refresh(); setPage(0) }} />}</DialogContent></Dialog>
    <Dialog open={Boolean(group)} onOpenChange={open => { if (!open && !pending) setGroup(null) }}><DialogContent><DialogHeader><DialogTitle>{group === "new" ? "New group" : "Edit group"}</DialogTitle><DialogDescription>Groups organize models; each model keeps its own pricing.</DialogDescription></DialogHeader><div className="grid gap-2"><label htmlFor="model-group-name" className="text-sm font-medium">Group name</label><Input id="model-group-name" placeholder="Production models" value={name} disabled={pending} onChange={event => setName(event.target.value)} /></div>
      <GroupMembershipPicker models={models.filter(model => !assigned.has(model.id) || groupIds.has(model.id))} selected={selectedIds} providers={providers} pending={pending} onMove={id => setSelected(current => current.includes(id) ? current.filter(value => value !== id) : [...current, id])} />
      <DialogFooter><Button variant="outline" disabled={pending} onClick={() => setGroup(null)}><XIcon />Cancel</Button><Button disabled={pending || !name.trim()} onClick={() => void saveGroup()}><SaveIcon />Save group</Button></DialogFooter></DialogContent></Dialog>
  </>
}
