import { useMemo, useState, type FormEvent } from "react"
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, TouchSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core"
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable"
import { BoxesIcon, BracesIcon, ChevronDownIcon, GripVerticalIcon, PlusIcon, SearchIcon, TestTube2Icon, Trash2Icon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { FormField, FormSubmitButton } from "@rawroute/ui/resource-feedback"
import { LoadingSpinner } from "@rawroute/ui/loading-spinner"
import { Badge } from "@rawroute/ui/badge"
import { Autocomplete, AutocompleteEmpty, AutocompleteInput, AutocompleteInputGroup, AutocompleteItem, AutocompleteList, AutocompletePopup, AutocompletePortal, AutocompletePositioner, AutocompleteTrigger } from "@rawroute/ui/autocomplete"
import { Button } from "@rawroute/ui/button"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { EmptyState } from "@rawroute/ui/empty-state"
import { Input } from "@rawroute/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rawroute/ui/select"
import { Textarea } from "@rawroute/ui/textarea"
import { comboMembers, memberPolicyConfigHash, normalizeComboCustomPayload, protectedComboPayloadFields, standardReasoningEfforts } from "../../contracts/combo-reasoning"
import { cn } from "@rawroute/ui/utils"
import type { ComboMember, Model, ModelCombo, Protocol, SharedModelView } from "../../contracts/domain"
import { modelUnavailable } from "../../contracts/catalog"

type TestResult = { status: "verified" | "unverified" | "invalid"; message: string; latencyMs: number }

function ValidationWarning({ validation }: Pick<ComboMember, "validation">) {
  if (!validation || validation.status === "verified") return null
  return <Badge variant={validation.status === "invalid" ? "destructive" : "outline"}>{validation.status}</Badge>
}

function memberIsConfigured(member: ComboMember, mode: string) {
  return mode !== "inherit" || Boolean(member.serviceTier || member.customPayload)
}

function memberCanBeTested(member: ComboMember, mode: string) {
  return mode === "override" || Boolean(member.serviceTier || member.customPayload)
}

type MemberCardProps = {
  member: ComboMember
  index: number
  open: boolean
  effortOptions: string[]
  protocol?: Protocol
  payloadDraft: string
  payloadError?: string
  testing: boolean
  onToggle: () => void
  onRemove: () => void
  onUpdate: (update: (member: ComboMember) => ComboMember) => void
  onPayloadChange: (value: string) => void
  onFormatPayload: () => void
  onTest: () => void
}

function SortableMemberCard({ member, index, open, effortOptions, protocol, payloadDraft, payloadError, testing, onToggle, onRemove, onUpdate, onPayloadChange, onFormatPayload, onTest }: MemberCardProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: member.modelId })
  const mode = member.reasoning?.mode || "inherit"
  const panelId = `combo-member-${index}`
  const configured = memberIsConfigured(member, mode)

  return <div ref={setNodeRef} style={{ "--sort-transform": transform ? `translateY(${transform.y}px)` : "none", "--sort-transition": transition } as React.CSSProperties} className={cn("sortable-member rounded-lg border bg-background shadow-sm", isDragging && "relative z-20 shadow-lg ring-2 ring-ring/30")}>
    <div className="flex min-h-12 items-center gap-2 px-2 py-2 sm:px-3">
      <Button {...attributes} {...listeners} type="button" size="icon-sm" variant="muted-ghost" className="cursor-grab touch-none active:cursor-grabbing" aria-label={`Drag ${member.modelId} to reorder`}><GripVerticalIcon /></Button>
      <span className="w-5 shrink-0 text-center text-xs tabular-nums text-muted-foreground">{index + 1}</span>
      <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" aria-expanded={open} aria-controls={panelId} onClick={onToggle}>
        <span className="min-w-0 truncate font-mono text-xs font-semibold">{member.modelId}</span>
        {mode === "override" && <Badge variant="outline">{member.reasoning?.effort}</Badge>}
        {mode === "provider-default" && <Badge variant="outline">Default</Badge>}
        {member.serviceTier === "fast" && <Badge variant="outline">{protocol === "anthropic-messages" ? "Claude Fast" : "OpenAI Fast"}</Badge>}
        {member.customPayload && <Badge variant="outline">Custom</Badge>}
        {!configured && <span className="hidden text-xs text-muted-foreground sm:inline">No overrides</span>}
        {configured && <ValidationWarning validation={member.validation} />}
      </button>
      <Button type="button" size="icon-sm" variant="ghost" aria-label={`${open ? "Collapse" : "Configure"} ${member.modelId}`} aria-expanded={open} aria-controls={panelId} onClick={onToggle}><ChevronDownIcon className={cn("transition-transform", open && "rotate-180")} /></Button>
      <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove ${member.modelId}`} onClick={onRemove}><Trash2Icon /></Button>
    </div>

    {open && <MemberPolicyEditor panelId={panelId} member={member} effortOptions={effortOptions} protocol={protocol} payloadDraft={payloadDraft} payloadError={payloadError} testing={testing} onUpdate={onUpdate} onPayloadChange={onPayloadChange} onFormatPayload={onFormatPayload} onTest={onTest} />}
  </div>
}

export function ComboForm({ combo, models, sharedModels, onSave }: { combo: ModelCombo | null; models: Model[]; sharedModels: SharedModelView[]; onSave: (combo: Partial<ModelCombo> & { originalId?: string }) => Promise<boolean> }) {
  const { apiPost } = useDashboardApi()
  const initialMembers = combo ? comboMembers(combo) : []
  const [pending, setPending] = useState(false)
  const [name, setName] = useState(combo?.name ?? "")
  const [testing, setTesting] = useState<Set<string>>(() => new Set())
  const [selectedModel, setSelectedModel] = useState<string | null>(null)
  const [members, setMembers] = useState<ComboMember[]>(initialMembers)
  const [openMembers, setOpenMembers] = useState<Set<string>>(() => new Set())
  const [payloadDrafts, setPayloadDrafts] = useState<Record<string, string>>(() => Object.fromEntries(initialMembers.map((member) => [member.modelId, JSON.stringify(member.customPayload || {}, null, 2)])))
  const [payloadErrors, setPayloadErrors] = useState<Record<string, string>>({})
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 180, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const targets = useMemo(() => {
    const enabledModels = models.filter((model) => model.enabled && !modelUnavailable(model)).map((model) => ({ id: model.gatewayModelId || model.id, label: model.gatewayModelId || model.id, detail: model.name, shared: false, protocol: model.providerProtocol, efforts: [...standardReasoningEfforts] }))
    const shared = sharedModels.filter((model) => model.status === "active" || model.status === "paused").map((model) => ({ id: model.qualifiedModelId, label: model.qualifiedModelId, detail: model.status === "paused" ? `${model.sourceModelName} · Waiting for Unlimited Mode` : model.sourceModelName, shared: true, protocol: model.providerProtocol, efforts: [...standardReasoningEfforts] }))
    return [...enabledModels, ...shared].sort((left, right) => left.label.localeCompare(right.label))
  }, [models, sharedModels])
  const targetById = useMemo(() => new Map(targets.map((target) => [target.id, target])), [targets])
  const selectableTargets = useMemo(() => targets.filter((target) => !members.some((member) => member.modelId === target.id)), [targets, members])

  function updateMember(modelId: string, update: (member: ComboMember) => ComboMember) {
    setMembers((current) => current.map((member) => {
      if (member.modelId !== modelId) return member
      const updated = update(member)
      return memberPolicyConfigHash(member) === memberPolicyConfigHash(updated) ? { ...updated, validation: member.validation } : { ...updated, validation: { status: "stale" } }
    }))
  }

  function addMember() {
    if (!selectedModel || members.some((member) => member.modelId === selectedModel) || members.length >= 8) return
    const sharedModelId = sharedModels.find((model) => model.qualifiedModelId === selectedModel && (model.status === "active" || model.status === "paused"))?.id
    if (!members.length) setName((current) => current || targetById.get(selectedModel)?.detail || "")
    setMembers((current) => [...current, { modelId: selectedModel, ...(sharedModelId ? { sharedModelId } : {}), reasoning: { mode: "inherit" } }])
    setPayloadDrafts((current) => ({ ...current, [selectedModel]: "{}" }))
    setOpenMembers((current) => new Set(current).add(selectedModel))
    setSelectedModel(null)
  }

  function removeMember(modelId: string) {
    setMembers((current) => current.filter((member) => member.modelId !== modelId))
    setOpenMembers((current) => { const next = new Set(current); next.delete(modelId); return next })
    setPayloadDrafts((current) => { const next = { ...current }; delete next[modelId]; return next })
    setPayloadErrors((current) => { const next = { ...current }; delete next[modelId]; return next })
  }

  function toggleMember(modelId: string) {
    setOpenMembers((current) => { const next = new Set(current); if (next.has(modelId)) next.delete(modelId); else next.add(modelId); return next })
  }

  function updateCustomPayload(modelId: string, value: string) {
    setPayloadDrafts((current) => ({ ...current, [modelId]: value }))
    try {
      const parsed = value.trim() ? JSON.parse(value) as unknown : {}
      const customPayload = normalizeComboCustomPayload(parsed)
      setPayloadErrors((current) => { const next = { ...current }; delete next[modelId]; return next })
      updateMember(modelId, (member) => ({ ...member, customPayload }))
    } catch (error) {
      setPayloadErrors((current) => ({ ...current, [modelId]: error instanceof Error ? error.message : "Custom payload is invalid." }))
    }
  }

  function formatCustomPayload(modelId: string) {
    try { updateCustomPayload(modelId, JSON.stringify(JSON.parse(payloadDrafts[modelId] || "{}"), null, 2)) }
    catch { setPayloadErrors((current) => ({ ...current, [modelId]: "Custom payload is not valid JSON." })) }
  }

  function reorderMembers(event: DragEndEvent) {
    if (!event.over || event.active.id === event.over.id) return
    setMembers((current) => {
      const oldIndex = current.findIndex((member) => member.modelId === event.active.id)
      const newIndex = current.findIndex((member) => member.modelId === event.over?.id)
      return oldIndex < 0 || newIndex < 0 ? current : arrayMove(current, oldIndex, newIndex)
    })
  }

  async function testMember(modelId: string) {
    const member = members.find((entry) => entry.modelId === modelId)
    if (!member) return
    setTesting((current) => new Set(current).add(modelId))
    try {
      const { result } = await apiPost<{ result: TestResult }>("/api/admin/combos/test", { member })
      setMembers((current) => current.map((entry) => entry.modelId === modelId ? { ...entry, validation: { status: result.status, testedAt: new Date().toISOString(), message: result.message } } : entry))
      if (result.status === "verified") toast.success(`${modelId} accepted the member policy`)
      else toast.error(result.message)
    } catch (error) { toast.error(error instanceof Error ? error.message : "Test failed") }
    finally { setTesting((current) => { const next = new Set(current); next.delete(modelId); return next }) }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!members.length) { toast.error("Select at least one model."); return }
    if (members.some((member) => payloadErrors[member.modelId])) { toast.error("Fix the custom payload JSON before saving."); return }
    const formData = new FormData(event.currentTarget)
    setPending(true)
    try { await onSave({ originalId: combo?.id || undefined, combo: String(formData.get("combo")), name: String(formData.get("name")), members }) }
    finally { setPending(false) }
  }

  return <form onSubmit={submit}>
    <DialogHeader><DialogTitle>{combo?.id ? "Edit combo" : "Add combo"}</DialogTitle><DialogDescription>Choose one model for an alias, or up to eight to try in order.</DialogDescription></DialogHeader>
    <div className="grid gap-4 py-4">
      <div className="grid gap-4 sm:grid-cols-2"><FormField label="Gateway ID"><Input name="combo" defaultValue={combo?.combo} placeholder="auto" pattern="[a-z0-9._/-]+" required /></FormField><FormField label="Name"><Input name="name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Automatic fallback" maxLength={80} required /></FormField></div>
      <FormField label="Models / fallback order"><div className="grid gap-2"><div className="flex gap-2"><Select value={selectedModel} onValueChange={setSelectedModel} itemToStringLabel={(value) => targetById.get(String(value))?.label || String(value)}><SelectTrigger className="flex-1"><SelectValue placeholder="Select a local or shared model" /></SelectTrigger><SelectContent>{selectableTargets.map((target) => <SelectItem key={target.id} value={target.id}><span className="font-mono">{target.label}</span><span className="ml-2 text-xs text-muted-foreground">{target.detail}</span>{target.shared && <Badge variant="secondary" className="ml-2">Shared</Badge>}</SelectItem>)}</SelectContent></Select><Button type="button" variant="outline" disabled={!selectedModel || members.length >= 8} onClick={addMember}><PlusIcon />Add model</Button></div>{!selectableTargets.length && <EmptyState title={targets.length ? "All available models are selected" : "No eligible models"} description={targets.length ? "Remove a member to make it available for selection again." : "Enable a provider model or use a model shared into this workspace."} icon={targets.length ? SearchIcon : BoxesIcon} variant="compact" treatment="embedded" />}</div></FormField>
      {members.length > 1 && <p className="text-xs text-muted-foreground">Drag to reorder.</p>}
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={reorderMembers}>
        <SortableContext items={members.map((member) => member.modelId)} strategy={verticalListSortingStrategy}>
          <div className="grid gap-2">{members.map((member, index) => <SortableMemberCard key={member.modelId} member={member} index={index} open={openMembers.has(member.modelId)} effortOptions={targetById.get(member.modelId)?.efforts || [...standardReasoningEfforts]} protocol={targetById.get(member.modelId)?.protocol} payloadDraft={payloadDrafts[member.modelId] ?? JSON.stringify(member.customPayload || {}, null, 2)} payloadError={payloadErrors[member.modelId]} testing={testing.has(member.modelId)} onToggle={() => toggleMember(member.modelId)} onRemove={() => removeMember(member.modelId)} onUpdate={(update) => updateMember(member.modelId, update)} onPayloadChange={(value) => updateCustomPayload(member.modelId, value)} onFormatPayload={() => formatCustomPayload(member.modelId)} onTest={() => void testMember(member.modelId)} />)}{!members.length && <EmptyState title="No models selected" description="Choose a model above, then add it. One model creates an alias; additional models provide fallback." icon={BoxesIcon} variant="compact" treatment="embedded" />}</div>
        </SortableContext>
      </DndContext>
    </div>
    <DialogFooter><FormSubmitButton pending={pending} disabled={!members.length || members.some((member) => Boolean(payloadErrors[member.modelId]))} idleLabel={combo?.id ? "Save changes" : "Add combo"} pendingLabel="Testing and saving..." /></DialogFooter>
  </form>
}

function MemberPolicyEditor({ panelId, member, effortOptions, protocol, payloadDraft, payloadError, testing, onUpdate, onPayloadChange, onFormatPayload, onTest }: Pick<MemberCardProps, "member" | "effortOptions" | "protocol" | "payloadDraft" | "payloadError" | "testing" | "onUpdate" | "onPayloadChange" | "onFormatPayload" | "onTest"> & { panelId: string }) {
  const mode = member.reasoning?.mode || "inherit"
  const configured = memberIsConfigured(member, mode)
  return <div id={panelId} className="grid gap-3 border-t bg-muted/10 p-3 sm:p-4">
      <div className="grid gap-3 sm:grid-cols-[1fr_1fr_1fr_auto]">
        <FormField label="Reasoning"><Select value={mode} onValueChange={(value) => value && onUpdate((current) => ({ ...current, reasoning: { mode: value as "inherit" | "provider-default" | "override", ...(value === "override" ? { effort: current.reasoning?.effort || effortOptions[0] || "medium" } : {}) } }))}><SelectTrigger aria-label="Reasoning" className="w-full"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="inherit">Inherit client</SelectItem><SelectItem value="provider-default">Provider default</SelectItem><SelectItem value="override">Override client</SelectItem></SelectContent></Select></FormField>
        <FormField label="Effort"><Autocomplete items={effortOptions} value={member.reasoning?.effort || ""} onValueChange={(effort) => onUpdate((current) => ({ ...current, reasoning: { mode: "override", effort } }))} openOnInputClick disabled={mode !== "override" || !effortOptions.length}><AutocompleteInputGroup><AutocompleteInput aria-label="Effort" placeholder="high" /><AutocompleteTrigger /></AutocompleteInputGroup><AutocompletePortal><AutocompletePositioner align="start"><AutocompletePopup><AutocompleteEmpty>No suggested efforts.</AutocompleteEmpty><AutocompleteList>{(effort: string) => <AutocompleteItem key={effort} value={effort}>{effort}</AutocompleteItem>}</AutocompleteList></AutocompletePopup></AutocompletePositioner></AutocompletePortal></Autocomplete></FormField>
        <ServiceTierField member={member} protocol={protocol} onUpdate={onUpdate} />
        <div className="flex items-end"><Button type="button" variant="outline" disabled={Boolean(payloadError) || testing || !memberCanBeTested(member, mode)} onClick={onTest}>{testing ? <LoadingSpinner /> : <TestTube2Icon />}Test model</Button></div>
      </div>

      <details className="rounded-md border bg-background" open={Boolean(payloadError)}>
        <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm font-medium"><BracesIcon className="size-4" />Custom payload{member.customPayload && <span className="text-xs font-normal text-muted-foreground">Configured</span>}<ChevronDownIcon className="ml-auto size-4" /></summary>
        <div className="grid gap-2 border-t p-3"><Textarea aria-label={`Custom payload for ${member.modelId}`} placeholder='{"temperature": 0.3}' value={payloadDraft} onChange={(event) => onPayloadChange(event.target.value)} variant="code"
                className="min-h-32" spellCheck={false} /><div className="flex flex-wrap items-center justify-between gap-2"><p className={payloadError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{payloadError || `Protected: ${protectedComboPayloadFields.join(", ")}. Nested objects merge; arrays and values replace.`}</p><div className="flex gap-2"><Button type="button" size="sm" variant="ghost" onClick={() => onPayloadChange("{}")}><XIcon />Clear</Button><Button type="button" size="sm" variant="outline" onClick={onFormatPayload}><BracesIcon />Format JSON</Button></div></div></div>
      </details>
      {member.validation?.message && configured && <p className="text-xs text-muted-foreground">{member.validation.message}</p>}
    </div>
}

function ServiceTierField({ member, protocol, onUpdate }: { member: ComboMember; protocol?: Protocol; onUpdate: MemberCardProps["onUpdate"] }) {
  return <FormField label="Service tier"><Select value={member.serviceTier || "inherit"} onValueChange={(value) => onUpdate((current) => ({ ...current, serviceTier: value === "fast" ? "fast" : undefined }))}><SelectTrigger aria-label="Service tier" className="w-full"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="inherit">Inherit client</SelectItem><SelectItem value="fast">Fast ({protocol === "anthropic-messages" ? "Claude" : "OpenAI"})</SelectItem></SelectContent></Select></FormField>
}
