import { formatModelRate } from "../../contracts/usage-display"
import { PlusIcon, Trash2Icon } from "lucide-react"
import { useState } from "react"
import { Button } from "@rawroute/ui/button"
import { Input } from "@rawroute/ui/input"
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@rawroute/ui/tabs"
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@rawroute/ui/select"
import { RateInputs } from "./model-rate-inputs"
import type { PricingContextTier, PricingRates, PricingServiceTier, Protocol } from "../../contracts/domain"
import type { PricingDraft } from "./model-editor-pricing"
import { serviceTierLabel, normalizeServiceTier } from "../../contracts/service-tier"
import type { ReactNode } from "react"
function Choose({
  value,
  items,
  onChange,
  label
}: {
  value: string
  items: Record<string, string>
  onChange: (v: string | null) => void
  label: string
}) {
  return (
    <Select value={value} items={items} onValueChange={onChange}>
      <SelectTrigger className="w-full" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {Object.entries(items).map(([k, v]) => (
          <SelectItem key={k} value={k}>
            {v}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
const usd = (n: number) => (Number.isFinite(n) ? formatModelRate(n) : "Not set")
function ContextRows({ rows, set, base, readOnly = false }: { rows: PricingContextTier[]; set: (v: PricingContextTier[]) => void; base: PricingRates; readOnly?: boolean }) {
  return (
    <div className="grid gap-4">
      {rows.map((row) => {
        const update = (patch: Partial<PricingContextTier>) => set(rows.map((r) => (r.id === row.id ? { ...r, ...patch } : r)))
        return (
          <div key={row.id} className="grid gap-3 rounded-lg border p-3">
            <div className="flex items-end justify-between gap-3">
              <label className="grid gap-2 text-sm font-medium">
                From input tokens
                <Input
                  type="number"
                  aria-label="Context threshold"
                  placeholder="e.g. 128000"
                  min="1"
                  disabled={readOnly}
                  value={row.thresholdTokens || ""}
                  onChange={(e) => update({ thresholdTokens: e.target.valueAsNumber })}
                />
              </label>
              {!readOnly && <Button size="sm" type="button" variant="ghost" onClick={() => set(rows.filter((r) => r.id !== row.id))}><Trash2Icon />
                Remove
              </Button>}
            </div>
            <RateInputs rates={row} prefix={`Context ${row.thresholdTokens}`} onChange={update} readOnly={readOnly} />
          </div>
        )
      })}
      {!readOnly && <Button
        type="button"
        variant="outline"
        onClick={() =>
          set([
            ...rows,
            { ...base, id: crypto.randomUUID(), thresholdTokens: Math.max(0, ...rows.map((r) => r.thresholdTokens)) + 32000 }
          ])
        }
      ><PlusIcon />
        Add threshold
      </Button>}
    </div>
  )
}
export function TierPanels({
  draft,
  onChange,
  standard,
  effective, catalogTiers = [], readOnly = false
}: {
  draft: PricingDraft
  onChange: (v: PricingDraft) => void
  standard: ReactNode
  effective: Protocol
  catalogTiers?: string[]
  readOnly?: boolean
}) {
  const [tab, setTab] = useState("standard")
  const [adding, setAdding] = useState(false),
    [id, setId] = useState("")
  const anth = effective === "anthropic-messages"
  const tiers = draft.serviceTiers
  const set = (serviceTiers: PricingServiceTier[]) => onChange({ ...draft, serviceTiers })
  return (
    <Tabs value={tab} onValueChange={setTab} spacing="comfortable">
      <TabsList>
        <TabsTrigger value="standard">Standard</TabsTrigger>
        <TabsTrigger value="context">Context</TabsTrigger>
        <TabsTrigger value="service">Service tiers</TabsTrigger>
      </TabsList>
      <TabsContent value="standard">{standard}</TabsContent>
      <TabsContent value="context" spacing="stack">
        <p className="text-sm text-muted-foreground">
          The highest threshold reached by a request sets its rates. Below the first threshold, standard rates apply.
        </p>
        <div className="text-xs font-medium">USD per million tokens</div>
        <ContextRows rows={draft.contextTiers} base={draft.rates} set={(contextTiers) => onChange({ ...draft, contextTiers })} readOnly={readOnly} />
      </TabsContent>
      <TabsContent value="service" spacing="stack">
        <p className="text-sm text-muted-foreground">
          Set prices for tiers your upstream offers. Adding a price does not enable a tier.
        </p>
        {tiers.map((t) => {
          const update = (p: Partial<PricingServiceTier>) => set(tiers.map((x) => (x === t ? { ...t, ...p, source: "custom" } : x)))
          return (
            <section
              aria-label={`${serviceTierLabel(t.serviceTier)} pricing`}
              key={t.serviceTier}
              className="grid gap-3 rounded-lg border p-3"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-medium">{serviceTierLabel(t.serviceTier)}</h3>
                {!readOnly && <Button type="button" size="sm" variant="ghost" onClick={() => set(tiers.filter((x) => x !== t))}><Trash2Icon />
                  Remove
                </Button>}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="grid gap-2 text-sm">
                  Pricing method
                  {readOnly ? <span className="text-sm text-muted-foreground">{t.multiplier === undefined ? "Set custom rates" : "Multiply base rates"}</span> : <Choose
                    label="Pricing method"
                    value={t.multiplier === undefined ? "custom" : "scale"}
                    items={{ scale: "Multiply base rates", custom: "Set custom rates" }}
                    onChange={(v) => update({ multiplier: v === "scale" ? 1 : undefined })}
                  />}
                </div>
                {t.multiplier !== undefined && (
                  <label className="grid gap-2 text-sm">
                    Multiplier
                    <Input
                      aria-label={`${serviceTierLabel(t.serviceTier)} multiplier`}
                      placeholder="e.g. 1.5"
                      type="number"
                      min="0"
                      step="any"
                      disabled={readOnly}
                      value={Number.isFinite(t.multiplier) ? t.multiplier : ""}
                      onChange={(e) => update({ multiplier: e.target.valueAsNumber })}
                    />
                  </label>
                )}
              </div>
              {t.multiplier !== undefined ? (
                <div className="grid gap-1 rounded-md bg-muted p-3 text-sm">
                  <span>
                    Input {usd(draft.rates.inputMicrosPerMillion * t.multiplier)} · Output{" "}
                    {usd(draft.rates.outputMicrosPerMillion * t.multiplier)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    Per million tokens at standard context. The multiplier also applies to cache and context rates.
                  </span>
                </div>
              ) : (
                <>
                  <p className="text-xs text-muted-foreground">USD per million tokens</p>
                  <RateInputs rates={t} prefix={serviceTierLabel(t.serviceTier)} onChange={update} readOnly={readOnly} />
                  <ContextRows
                    rows={t.contextTiers}
                    base={{
                      inputMicrosPerMillion: t.inputMicrosPerMillion,
                      outputMicrosPerMillion: t.outputMicrosPerMillion,
                      cacheReadMicrosPerMillion: t.cacheReadMicrosPerMillion,
                      cacheCreationMicrosPerMillion: t.cacheCreationMicrosPerMillion
                    }}
                    set={(contextTiers) => update({ contextTiers })}
                    readOnly={readOnly}
                  />
                </>
              )}
            </section>
          )
        })}
        {readOnly ? null : adding ? (
          <div className="grid gap-2">
            <label className="grid gap-2 text-sm">
              Tier ID
              <Input
                aria-label="Custom service tier ID"
                placeholder="Choose or enter a tier ID"
                value={id}
                list="tier-ids"
                onChange={(e) => setId(e.target.value)}
              />
            </label>
            <datalist id="tier-ids">
              {[...new Set([...(anth ? ["fast"] : ["priority", "flex", "ultrafast"]), ...catalogTiers])]
                .filter((k) => !tiers.some((t) => t.serviceTier === k))
                .map((k) => (
                  <option key={k} value={k} />
                ))}
            </datalist>
            <Button
              type="button"
              disabled={
                !id ||
                normalizeServiceTier(id) !== id ||
                ["default", "standard", "auto"].includes(id) ||
                tiers.some((t) => t.serviceTier === id)
              }
              onClick={() => {
                set([...tiers, { ...draft.rates, serviceTier: id, source: "custom", multiplier: 1, contextTiers: [] }])
                setId("")
                setAdding(false)
              }}
            ><PlusIcon />
              Add
            </Button>
          </div>
        ) : readOnly ? null : (
          <Button type="button" variant="outline" onClick={() => setAdding(true)}><PlusIcon />
            Add service tier
          </Button>
        )}
      </TabsContent>
    </Tabs>
  )
}
