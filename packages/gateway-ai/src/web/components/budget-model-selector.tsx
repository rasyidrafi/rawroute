import { useId, useMemo, useState } from "react"
import { DatabaseIcon, SearchIcon, XIcon } from "lucide-react"
import { Badge } from "@rawroute/ui/badge"
import { Button } from "@rawroute/ui/button"
import { Checkbox } from "@rawroute/ui/checkbox"
import { EmptyState } from "@rawroute/ui/empty-state"
import { FieldDescription, FieldLegend, FieldSet } from "@rawroute/ui/field"
import { Input } from "@rawroute/ui/input"
import type { RoutingModelOption } from "../../contracts/catalog"

export function BudgetModelSelector({ title, description, modelIds, modelOptions, pending, onChange }: {
  title: string
  description: string
  modelIds: string[]
  modelOptions: RoutingModelOption[]
  pending: boolean
  onChange: (modelIds: string[]) => void
}) {
  const selectorId = useId()
  const [search, setSearch] = useState("")
  const normalizedSearch = search.trim().toLowerCase()
  const selectedIds = useMemo(() => new Set(modelIds), [modelIds])
  const groups = useMemo(() => {
    const entries = new Map<string, RoutingModelOption>()
    for (const model of modelOptions) entries.set(model.id, model)
    for (const id of selectedIds) {
      if (!entries.has(id)) entries.set(id, { id, name: id, provider: "Unavailable", kind: "model", available: false, unavailableReason: "Model or routing entry removed", members: [] })
    }
    const buckets = new Map<string, RoutingModelOption[]>()
    for (const model of entries.values()) {
      if (!model.available && !selectedIds.has(model.id)) continue
      const group = !model.available ? "Unavailable" : model.kind !== "model" ? "Aliases & combos" : model.provider.trim() || "Other models"
      const items = buckets.get(group)
      if (items) items.push(model)
      else buckets.set(group, [model])
    }
    for (const items of buckets.values()) items.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    const rank = (name: string) => name === "Unavailable" ? 2 : name === "Other models" ? 1 : 0
    return [...buckets].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
  }, [selectedIds, modelOptions])
  const searching = !!normalizedSearch
  const searchIndex = useMemo(() => searching ? groups.map(([, models]) => models.map(model =>
    `${model.name} ${model.id} ${model.provider} ${model.members.join(" ")}`.toLowerCase()
  )) : null, [groups, searching])
  const sortedGroups = useMemo(() => {
    if (!searchIndex) return groups
    const matches: typeof groups = []
    groups.forEach(([group, models], i) => {
      const filtered = models.filter((_, j) => searchIndex[i][j].includes(normalizedSearch))
      if (filtered.length) matches.push([group, filtered])
    })
    return matches
  }, [groups, searchIndex, normalizedSearch])
  const toggleModel = (id: string, selected: boolean) => onChange(selected ? [...new Set([...modelIds, id])] : modelIds.filter((modelId) => modelId !== id))

  return <FieldSet>
    <FieldLegend variant="label">{title}</FieldLegend>
    <div className="flex items-center gap-2"><Badge variant="outline">{modelIds.length} selected</Badge>{modelIds.length > 0 && <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => onChange([])}><XIcon />Clear all</Button>}</div>
    <FieldDescription>{description}</FieldDescription>
    <div className="min-w-0 overflow-hidden rounded-lg border">
      <div className="p-1 pb-0"><div className="relative flex h-8 items-center rounded-lg border border-input/30 bg-input/30"><SearchIcon className="pointer-events-none absolute left-2 size-4 opacity-50" /><Input aria-label={`Search ${title.toLowerCase()}`} placeholder="Search name, ID, or provider..." value={search} onChange={(event) => setSearch(event.target.value)} disabled={pending} variant="inline" inset="icon" /></div></div>
      <div className="max-h-72 overflow-y-auto overscroll-contain p-1" aria-label={title}>
        {sortedGroups.map(([group, models]) => <div key={group} role="group" aria-label={group}>
          <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">{group} ({models.length})</div>
          {models.map(model => {
            const selected = selectedIds.has(model.id)
            const checkboxId = `${selectorId}-${encodeURIComponent(model.id)}`
            return <label key={model.id} htmlFor={checkboxId} className="flex cursor-pointer items-center gap-3 rounded-sm px-2 py-1.5 text-sm hover:bg-muted focus-within:bg-muted has-disabled:cursor-not-allowed has-disabled:opacity-50">
              <span className="min-w-0 flex-1"><span className="flex flex-wrap items-center gap-2"><span className="break-words font-medium">{model.name}</span>{!model.available && <Badge variant="outline">Unavailable</Badge>}</span>
                {model.name !== model.id && <span className="block break-all font-mono text-xs text-muted-foreground">{model.id}</span>}
                {model.members.length > 0 && <span className="block break-words text-xs text-muted-foreground">Members: {model.members.join(" → ")}</span>}
                {!model.available && <span className="block text-xs text-muted-foreground">{model.unavailableReason}. Remove this selection or keep it for when the model returns.</span>}
              </span>
              <Checkbox id={checkboxId} aria-label={model.name} checked={selected} onCheckedChange={(checked) => toggleModel(model.id, checked === true)} disabled={pending} />
            </label>
          })}
        </div>)}
        {!sortedGroups.length && <EmptyState title={groups.length ? "No models match your search" : "No enabled models available"} description={groups.length ? "Try a different model name, ID, or provider." : "Enable or add a model before selecting it here."} icon={groups.length ? SearchIcon : DatabaseIcon} variant="compact" treatment="embedded" />}
      </div>
    </div>
  </FieldSet>
}
