import { memo, useCallback, useMemo, useState } from "react"
import { CheckIcon, ChevronsUpDownIcon } from "lucide-react"
import { Badge } from "@rawroute/ui/badge"
import { Button } from "@rawroute/ui/button"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@rawroute/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@rawroute/ui/popover"

export type ComboModelOption = { id: string; label: string; detail: string; shared: boolean; provider?: string | null }

/** Groups combo targets by provider, matching the request log picker with unattributed providers last. */
export function groupComboModelOptions(options: ComboModelOption[]) {
  const groups = new Map<string, ComboModelOption[]>()
  for (const option of options) {
    if (!option.id) continue
    const provider = option.provider?.trim() || "Other models"
    const entries = groups.get(provider) || []
    entries.push(option)
    groups.set(provider, entries)
  }
  const byName = (left: ComboModelOption, right: ComboModelOption) => left.detail.localeCompare(right.detail) || left.label.localeCompare(right.label)
  return [...groups.entries()]
    .sort(([left], [right]) => (left === "Other models" ? 1 : right === "Other models" ? -1 : left.localeCompare(right)))
    .map(([provider, models]) => ({ provider, models: models.sort(byName) }))
}

/** Searchable combo target picker: model names lead and gateway IDs stay visible for disambiguation. */
export function ComboModelPicker({ value, options, onChange, disabled }: { value: string | null; options: ComboModelOption[]; onChange: (value: string) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const selected = useMemo(() => value === null ? undefined : options.find(option => option.id === value), [options, value])
  const select = useCallback((next: string) => { onChange(next); setOpen(false); setSearch("") }, [onChange])
  return <div className="min-w-0 flex-1">
    <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setSearch("") }}>
      <PopoverTrigger render={<Button type="button" variant="outline" className="h-auto min-h-8 w-full min-w-0 justify-between text-left" disabled={disabled}>
        {selected
          ? <span className="flex min-w-0 max-w-full flex-1 flex-col items-start gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
              <span className="max-w-full truncate font-medium">{selected.detail}</span>
              {selected.detail !== selected.label && <span title={selected.id} className="max-w-full truncate font-mono text-xs text-muted-foreground">{selected.label}</span>}
            </span>
          : <span className="min-w-0 flex-1 truncate text-muted-foreground">Select a local or shared model</span>}
        {selected?.shared && <Badge variant="secondary">Shared</Badge>}
        <ChevronsUpDownIcon className="size-4 shrink-0 opacity-50" />
      </Button>} />
      <PopoverContent side="bottom" align="start" sideOffset={4} padding="none" aria-label="Choose a model" className="w-(--anchor-width) min-w-72 max-w-[calc(100vw-2rem)] overflow-hidden">
        <Command label="Search models" variant="embedded" className="h-auto max-h-(--available-height)">
          <CommandInput placeholder="Search name, ID, or provider..." aria-label="Search models" value={search} onValueChange={setSearch} />
          <CommandList variant="padded" className="overscroll-contain" aria-label="Models">
            <ComboModelGroups options={options} value={value} select={select} />
            <CommandEmpty>No models match your search.</CommandEmpty>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  </div>
}

// cmdk filters mounted items itself; typing shouldn't rebuild every option's JSX.
type ComboModelGroupsProps = { options: ComboModelOption[]; value: string | null; select: (id: string) => void }

const ComboModelGroups = memo(function ComboModelGroups(props: ComboModelGroupsProps) {
  const { options, value, select } = props
  const groups = useMemo(() => groupComboModelOptions(options), [options])
  return groups.map((group) => <CommandGroup variant="flush" key={group.provider} heading={`${group.provider} (${group.models.length})`}>
    {group.models.map((option) => <CommandItem key={option.id} value={`${option.detail} ${option.id} ${option.provider || ""}`} keywords={[option.label]} onSelect={() => select(option.id)}>
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{option.detail}</div>
        {option.detail !== option.label && <div title={option.id} className="truncate font-mono text-xs text-muted-foreground">{option.label}</div>}
      </div>
      {option.shared && <Badge variant="secondary">Shared</Badge>}
      {value === option.id && <CheckIcon aria-hidden className="size-4" />}
    </CommandItem>)}
  </CommandGroup>)
})
