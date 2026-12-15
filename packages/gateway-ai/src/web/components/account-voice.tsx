import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { CheckIcon, ChevronsUpDownIcon, Mic, Play, Square, UserCheck, Users } from "lucide-react"
import { toast } from "sonner"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Badge } from "@rawroute/ui/badge"
import { Button } from "@rawroute/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@rawroute/ui/card"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@rawroute/ui/command"
import { LoadingSpinner } from "@rawroute/ui/loading-spinner"
import { Popover, PopoverContent, PopoverTrigger } from "@rawroute/ui/popover"
import { Skeleton } from "@rawroute/ui/skeleton"

type Account = { id: string; name: string; enabled: boolean }
type Voice = { id: string; name: string; description?: string; accent?: string; previewUrl?: string }
type Settings = { voice: string | null; voices: Voice[] }
type Result = { account: Account; settings?: Settings }

// Fallback descriptions and language labels from https://help.openai.com/en/articles/8400625
const descriptions: Record<string, string> = { arbor: "Easygoing and versatile", breeze: "Animated and earnest", cove: "Composed and direct", ember: "Confident and optimistic", juniper: "Open and upbeat", maple: "Cheerful and candid", sol: "Savvy and relaxed", spruce: "Calm and affirming", vale: "Bright and inquisitive" }
const accents: Record<string, string> = { viola: "Brazil", rio: "Brazil", aube: "French", rivage: "French", sonna: "German", miko: "German", leher: "Hindi", neer: "Hindi", himari: "Japanese", rindo: "Japanese", haetsal: "Korean", hanul: "Korean", tinta: "Mexican Spanish", arrullo: "Mexican Spanish", bubbie: "English" }
function detail(voice?: Voice) {
  return voice ? [...new Set([voice.description?.trim() || descriptions[voice.id], voice.accent?.trim() || accents[voice.id]].filter(Boolean))].join(" · ") : ""
}
function url(id: string) { return `/api/admin/oauth-providers/${encodeURIComponent(id)}/voice` }

function VoicePicker({ options, value, disabled, onChange }: { options: Voice[]; value: string; disabled: boolean; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false)
  const selected = options.find(option => option.id === value)
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger render={<Button aria-label="Account voice" variant="outline" size="sm" disabled={disabled} className="max-w-full justify-between"><span className="truncate">{selected?.name || (value === "__mixed" ? "Mixed" : value || "Choose voice")}</span><ChevronsUpDownIcon className="shrink-0 opacity-50" /></Button>} />
    <PopoverContent side="bottom" align="start" sideOffset={4} padding="none" className="w-80 max-w-[calc(100vw-2rem)] overflow-hidden">
      <Command variant="embedded" className="h-auto max-h-(--available-height)">
        <CommandInput aria-label="Search voices" placeholder="Search name, tone, or accent…" />
        <CommandList variant="padded"><CommandGroup variant="flush" heading={`Voices (${options.length})`}>
          {[...options].sort((a, b) => a.name.localeCompare(b.name)).map(option => <CommandItem key={option.id} value={`${option.name} ${option.id} ${detail(option)}`} onSelect={() => { onChange(option.id); setOpen(false) }}>
            <div className="min-w-0 flex-1"><div className="font-medium">{option.name}</div>{detail(option) && <div className="text-xs text-muted-foreground">{detail(option)}</div>}</div>
            {option.id === value && <CheckIcon className="size-4" aria-hidden />}
          </CommandItem>)}
        </CommandGroup><CommandEmpty>No matching voices.</CommandEmpty></CommandList>
      </Command>
    </PopoverContent>
  </Popover>
}

function Preview({ option }: { option?: Voice }) {
  const audio = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [error, setError] = useState(false)
  const src = option?.previewUrl?.startsWith("https://") ? option.previewUrl : undefined
  useEffect(() => { const player = audio.current; return () => { player?.pause() } }, [])
  return <><audio ref={audio} preload="none" src={src} onEnded={() => setPlaying(false)} onPause={() => setPlaying(false)} onError={() => setError(true)} />
    <Button size="sm" variant="outline" disabled={!src} title={src ? `Listen to ${option?.name}` : "No preview available"} onClick={async () => {
      const player = audio.current
      if (!player || !src) return
      if (!player.paused) { player.pause(); player.currentTime = 0; return }
      setError(false)
      try { await player.play(); setPlaying(true) } catch { setError(true) }
    }}>{playing ? <Square /> : <Play />}{playing ? "Stop" : "Preview"}</Button>
    {error && <small role="alert">Could not play this sample.</small>}</>
}

export function AccountVoiceCard({ accounts, scope, onSavingChange }: { accounts: Array<{ id: string; name: string; enabled: boolean }>; scope: string; onSavingChange?: (saving: boolean) => void }) {
  const { workspaceId } = useDashboardApi()
  const selected = accounts.filter(account => account.enabled && (scope === "all" || account.id === scope))
  return <AccountVoiceContent key={JSON.stringify([workspaceId, scope])} accounts={selected} all={scope === "all"} onSavingChange={onSavingChange} />
}

function useAccountVoice(accounts: Account[], onSavingChange?: (saving: boolean) => void) {
  const { fetcher, apiPatch } = useDashboardApi()
  const [results, setResults] = useState<Result[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [draft, setDraft] = useState("")
  const [message, setMessage] = useState("")
  const [failedIds, setFailedIds] = useState<string[] | null>(null)
  const active = useRef(true)
  const generation = useRef(0)
  const accountsRef = useRef(accounts)
  useEffect(() => { accountsRef.current = accounts }, [accounts])
  const refresh = useCallback(async () => {
    const request = ++generation.current
    const next = await Promise.all(accountsRef.current.map(async account => {
      try { return { account, settings: await fetcher<Settings>(url(account.id)) } } catch { return { account } }
    }))
    if (active.current && request === generation.current) { setResults(next); setLoading(false) }
  }, [fetcher])
  const accountIds = JSON.stringify(accounts.map(account => account.id).sort())
  useEffect(() => { const requests = generation; active.current = true; return () => { active.current = false; requests.current++ } }, [])
  useEffect(() => { void accountIds; void refresh() }, [accountIds, refresh])
  const resultIds = new Set(results.map(result => result.account.id))
  const complete = results.length === accounts.length && accounts.every(account => resultIds.has(account.id)) && results.every(result => result.settings)
  const voiceSets = results.map(result => new Set(result.settings?.voices.map(voice => voice.id)))
  const options = complete && results.length ? results[0].settings!.voices.filter(voice => voiceSets.every(ids => ids.has(voice.id))) : []
  const current = complete && results.length ? new Set(results.map(result => result.settings!.voice)).size > 1 ? "__mixed" : results[0].settings!.voice || "" : ""
  const chosen = draft || current
  const option = options.find(voice => voice.id === chosen)
  async function apply() {
    if (!draft || saving || (!complete && !failedIds)) return
    const failedSet = new Set(failedIds)
    const targets = failedIds ? accounts.filter(account => failedSet.has(account.id)) : accounts
    if (!targets.length) return
    setSaving(true); setMessage(""); onSavingChange?.(true)
    try {
      const outcomes = await Promise.all(targets.map(async account => {
        try { await apiPatch(url(account.id), { voice: draft }); return null } catch { return account }
      }))
      if (!active.current) return
      const failed = outcomes.filter((account): account is Account => account !== null)
      setFailedIds(failed.length ? failed.map(account => account.id) : null)
      if (failed.length) setMessage(`Could not save voice for: ${failed.map(account => account.name).join(", ")}. Try again.`)
      else { setDraft(""); toast.success("Voice updated") }
      await refresh()
    } finally {
      if (active.current) setSaving(false)
      onSavingChange?.(false)
    }
  }
  const retryIds = failedIds && new Set(failedIds)
  const retryCount = retryIds ? accounts.filter(account => retryIds.has(account.id)).length : 0
  return { results, loading, saving, draft, setDraft, message, setMessage, failedIds, setFailedIds, complete, options, chosen, option, refresh, setLoading, apply, retryCount }
}

function AccountVoiceContent({ accounts, all, onSavingChange }: { accounts: Account[]; all: boolean; onSavingChange?: (saving: boolean) => void }) {
  const state = useAccountVoice(accounts, onSavingChange)
  const { results, loading, message, failedIds, complete, options, refresh, setLoading } = state
  return <Card className="h-full"><CardHeader><CardTitle variant="icon"><Mic size={18} />Account voice</CardTitle><CardDescription>Applies to future Codex Live calls across apps.</CardDescription></CardHeader>
    <CardContent aria-busy={loading && accounts.length > 0}>
      {message && <p role={failedIds ? "alert" : "status"} className="mb-3 text-sm">{message}</p>}
      {!accounts.length ? <p className="text-sm text-muted-foreground">No enabled accounts available.</p> : loading ? <VoiceLoading accounts={accounts} all={all} /> : <>
        <VoiceControls state={state} all={all} count={accounts.length} />
        {!complete && <p role="alert" className="mt-3 text-sm">Could not load voice settings for all accounts. <button className="underline" onClick={() => { setLoading(true); void refresh() }}>Try again</button></p>}
        {complete && !options.length && <p className="mt-3 text-sm text-muted-foreground">No voices are available for all selected accounts.</p>}
        <VoiceResults results={results} all={all} />
      </>}
    </CardContent></Card>
}

function VoiceControls({ state, all, count }: { state: ReturnType<typeof useAccountVoice>; all: boolean; count: number }) {
  const { saving, setDraft, setMessage, setFailedIds, complete, options, chosen, option } = state
  return <><VoiceControlRow apply={<ApplyVoiceButton state={state} all={all} count={count} />}>
    <VoicePicker options={options} value={chosen} disabled={saving || !complete || !options.length} onChange={value => { setDraft(value); setFailedIds(null); setMessage("") }} />
    <Preview key={`${chosen}:${option?.previewUrl || ""}`} option={option} />
  </VoiceControlRow>
  {detail(option) && <div className="mt-1 text-xs text-muted-foreground">{detail(option)}</div>}</>
}

function ApplyVoiceButton({ state, all, count }: { state: ReturnType<typeof useAccountVoice>; all: boolean; count: number }) {
  const { saving, draft, failedIds, complete, apply, retryCount } = state
  const plural = all && count > 1 && (!failedIds || retryCount > 1)
  const label = failedIds ? `Retry ${retryCount === 1 ? "account" : `${retryCount} accounts`}` : all && count > 1 ? `Apply to ${count} accounts` : "Apply to account"
  return <Button aria-busy={saving} disabled={!draft || saving || (failedIds ? !retryCount : !complete)} onClick={() => void apply()}>{saving ? <LoadingSpinner /> : plural ? <Users /> : <UserCheck />}{label}</Button>
}

function VoiceControlRow({ children, apply }: { children: ReactNode; apply: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-between gap-2"><div className="flex flex-wrap items-center gap-2">{children}</div>{apply}</div>
}

function VoiceLoading({ accounts, all }: { accounts: Account[]; all: boolean }) {
  return <div aria-hidden="true">
    <VoiceControlRow apply={<Skeleton className="h-8 w-36" />}>
      <Skeleton className="h-7 w-28" />
      <Skeleton className="h-7 w-20" />
    </VoiceControlRow>
    <Skeleton className="mt-1 h-4 w-44 max-w-full" />
    <VoiceResultsLayout>{all ? accounts.map(account => <VoiceResultRow key={account.id} label={<Skeleton className="h-4 w-28 max-w-full" />} value={<Skeleton className="h-4 w-16" />} />) :
      <div className="space-y-2">
        <VoiceResultRow label="Account" value={<Skeleton className="h-4 w-28" />} />
        <VoiceResultRow label="Available voices" value={<Skeleton className="h-5 w-7" shape="pill" />} />
        <VoiceResultRow label="Current voice" value={<Skeleton className="h-4 w-16" />} />
      </div>}
    </VoiceResultsLayout>
  </div>
}

function VoiceResultsLayout({ children }: { children: ReactNode }) {
  return <div className="mt-4 space-y-2 border-t pt-3 text-sm">{children}</div>
}

function VoiceResultRow({ label, value }: { label: ReactNode; value: ReactNode }) {
  return <div className="flex min-h-5 items-center justify-between gap-2">{label}{value}</div>
}

function VoiceResults({ results, all }: { results: Result[]; all: boolean }) {
  return <VoiceResultsLayout>{results.map(result => {
    const current = result.settings ? result.settings.voices.find(voice => voice.id === result.settings?.voice)?.name || result.settings.voice || "Not set" : "Unavailable"
    const name = <span className="truncate">{result.account.name}</span>
    return all ? <VoiceResultRow key={result.account.id} label={name} value={<span>{current}</span>} /> :
      <div key={result.account.id} className="space-y-2">
        <VoiceResultRow label="Account" value={name} />
        <VoiceResultRow label="Available voices" value={<Badge variant="secondary">{result.settings?.voices.length ?? "—"}</Badge>} />
        <VoiceResultRow label="Current voice" value={<span>{current}</span>} />
      </div>
  })}</VoiceResultsLayout>
}
