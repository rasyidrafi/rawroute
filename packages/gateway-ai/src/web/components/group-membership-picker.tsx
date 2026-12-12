import { modelUnavailable } from "../../contracts/catalog"
import { useState } from "react"
import { MinusIcon, PlusIcon } from "lucide-react"
import { Button } from "@rawroute/ui/button"
import { Input } from "@rawroute/ui/input"
import { ScrollArea } from "@rawroute/ui/scroll-area"
import type { Model, Provider } from "../../contracts/domain"

function MembershipList({ models, removing, empty, onMove, pending }: { models: Model[]; removing?: boolean; empty: string; onMove: (id: string) => void; pending: boolean }) {
  return <ScrollArea variant="bordered" viewportClassName="max-h-[min(12rem,22svh)] overscroll-contain">
    {models.length ? <ul className="divide-y">{models.map(model => {
      const gatewayId = model.gatewayModelId || model.id
      const action = `${removing ? "Remove" : "Add"} ${model.name} (${gatewayId})`
      return <li key={model.id} className="flex items-center justify-between gap-3 px-3 py-2"><div className="min-w-0"><div className="text-sm font-medium wrap-anywhere">{model.name}</div><div className="font-mono text-xs text-muted-foreground wrap-anywhere">{gatewayId}</div></div><Button size="icon-sm" variant="outline" disabled={pending} aria-label={action} title={action} onClick={() => onMove(model.id)}>{removing ? <MinusIcon /> : <PlusIcon />}</Button></li>
    })}</ul> : <p className="px-3 py-2 text-sm text-muted-foreground">{empty}</p>}
  </ScrollArea>
}

export function GroupMembershipPicker({ models, selected, providers, pending, onMove }: { models: Model[]; selected: Set<string>; providers: Map<string, Provider>; pending: boolean; onMove: (id: string) => void }) {
  const [search, setSearch] = useState("")
  const query = search.trim().toLowerCase()
  const members = models.filter(model => selected.has(model.id))
  const available = models.filter(model => !selected.has(model.id) && model.enabled && providers.get(model.providerId)?.enabled && !modelUnavailable(model) && [model.name, model.gatewayModelId || model.id, providers.get(model.providerId)?.name].some(value => value?.toLowerCase().includes(query)))
  return <><section aria-label="In this group" className="grid gap-2"><div className="flex items-center justify-between gap-2"><h3 className="text-sm font-medium">In this group</h3><span className="text-xs text-muted-foreground">{members.length} {members.length === 1 ? "model" : "models"}</span></div><MembershipList models={members} removing empty="No models in this group." pending={pending} onMove={onMove} /></section>
    <section aria-label="Available models" className="grid gap-2"><h3 className="text-sm font-medium">Available models</h3><Input aria-label="Search available models" placeholder="Search model, provider, or gateway ID" value={search} onChange={event => setSearch(event.target.value)} /><MembershipList models={available} empty={query ? "No matching models." : "No available models."} pending={pending} onMove={onMove} /></section></>
}
