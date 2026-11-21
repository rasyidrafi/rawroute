import { FormField } from "@rawroute/ui/resource-feedback"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rawroute/ui/select"
import { Autocomplete, AutocompleteEmpty, AutocompleteInput, AutocompleteInputGroup, AutocompleteItem, AutocompleteList, AutocompletePopup, AutocompletePortal, AutocompletePositioner, AutocompleteTrigger } from "@rawroute/ui/autocomplete"
import { standardReasoningEfforts } from "../../contracts/combo-reasoning"
import type { ComboMember } from "../../contracts/domain"

function PolicySelect({ label, value, items, disabled, change }: { label:string; value:string; items:Record<string,string>; disabled?:boolean; change:(v:string)=>void }) {
  return <FormField label={label}><Select items={items} value={value} disabled={disabled} onValueChange={v=>v&&change(v)}><SelectTrigger aria-label={label} title={items[value]} className="min-w-0 w-full"><SelectValue className="min-w-0"><span className="block min-w-0 truncate">{items[value]}</span></SelectValue></SelectTrigger><SelectContent>{Object.entries(items).map(([id,text])=><SelectItem key={id} value={id}>{text}</SelectItem>)}</SelectContent></Select></FormField>
}

function serviceTierItems(combo:boolean,modelTier:string|undefined,tiers:string[],tier:string|undefined) {
  const tierItems:Record<string,string>={inherit:'Inherit'}
  if(combo) tierItems['provider-default']=`Provider default (${modelTier||'Inherit'})`
  for(const id of tiers) if(id) tierItems[`tier:${id}`]=id
  if (tier && !['inherit','provider-default'].includes(tier) && !tiers.includes(tier.replace(/^tier:/, ''))) tierItems[`tier:${tier.replace(/^tier:/, '')}`]=tier.replace(/^tier:/, '')
  return tierItems
}

export function RequestPolicyFields({ combo=false, reasoning, tier, tiers, modelEffort, modelTier, onReasoning, onTier }: { combo?:boolean; reasoning?:ComboMember['reasoning']|null; tier?:string; tiers:string[]; modelEffort?:string; modelTier?:string; onReasoning:(v:NonNullable<ComboMember['reasoning']>)=>void; onTier:(v:string)=>void }) {
  const base=combo?'provider-default':'inherit', override=reasoning?.mode==='override'
  const tierItems=serviceTierItems(combo,modelTier,tiers,tier)
  return <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-3 [&>*]:min-w-0"><PolicySelect label="Reasoning" value={override?'override':base} items={{[base]:combo?'Provider default':'Inherit',override:'Override client'}} change={v=>onReasoning(v==='override'?{mode:'override',effort:reasoning?.effort||'medium'}:{mode:base})}/>
    {override?<FormField label="Effort"><Autocomplete items={[...standardReasoningEfforts]} value={reasoning?.effort||''} onValueChange={effort=>onReasoning({mode:'override',effort})} openOnInputClick><AutocompleteInputGroup><AutocompleteInput aria-label="Effort" placeholder="high"/><AutocompleteTrigger/></AutocompleteInputGroup><AutocompletePortal><AutocompletePositioner><AutocompletePopup><AutocompleteEmpty>No suggested efforts.</AutocompleteEmpty><AutocompleteList>{(v:string)=><AutocompleteItem key={v} value={v}>{v}</AutocompleteItem>}</AutocompleteList></AutocompletePopup></AutocompletePositioner></AutocompletePortal></Autocomplete></FormField>:<PolicySelect label="Effort" value={base} disabled items={{[base]:combo?`Provider default (${modelEffort||'Inherit'})`:'Inherit'}} change={()=>{}}/>}
    <PolicySelect label="Service tier" value={tier && !['inherit','provider-default'].includes(tier) ? `tier:${tier.replace(/^tier:/, '')}` : tier||base} items={tierItems} change={v=>onTier(v.startsWith('tier:') && !['inherit','provider-default'].includes(v.slice(5)) ? v.slice(5) : v)}/></div>
}
