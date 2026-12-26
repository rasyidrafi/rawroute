import type { CatalogPricingInput, PricingRates, PricingServiceTier } from "../contracts/domain"
import { normalizeServiceTier } from "../contracts/service-tier"

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function micros(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value * 1_000_000) : 0
}

function threshold(value: unknown) {
  const when = record(value)
  if (Object.keys(when).length !== 1) return undefined
  const context = record(when.context)
  if (Object.keys(context).length !== 1) return undefined
  const tokens = typeof context.gt === "number" ? context.gt + 1 : context.gte
  return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined
}

function cacheWrite(value: unknown) {
  if (typeof value === "number") return value
  const rates = record(value)
  // The existing cache-creation rate represents the provider's short TTL.
  return rates["5m"] ?? rates["30m"] ?? rates["1h"] ?? rates["12h"]
}

function complete(rates: Partial<PricingRates>): PricingRates {
  return { inputMicrosPerMillion: rates.inputMicrosPerMillion ?? 0, outputMicrosPerMillion: rates.outputMicrosPerMillion ?? 0, cacheReadMicrosPerMillion: rates.cacheReadMicrosPerMillion ?? 0, cacheCreationMicrosPerMillion: rates.cacheCreationMicrosPerMillion ?? 0 }
}

/** The legacy projection fills missing rates and omits editor multipliers. */
export function modelsDevPricing(detail: Record<string, unknown>, input = modelsDevPricingInput(detail)) {
  const contexts = (tiers: CatalogPricingInput["contextTiers"]) => tiers.map(tier => ({ id: tier.id, thresholdTokens: tier.thresholdTokens, ...complete(tier) }))
  const serviceTiers: PricingServiceTier[] = input.serviceTiers.map(tier => ({ serviceTier: tier.serviceTier, source: "catalog", ...complete(tier), contextTiers: contexts(tier.contextTiers) }))
  return { pricing: complete(input.pricing), contextTiers: contexts(input.contextTiers), serviceTiers }
}

/** Editor input preserves missing catalog values; legacy projections remain unchanged. */
export function modelsDevPricingInput(detail: Record<string, unknown>): CatalogPricingInput {
  const cost = record(detail.cost)
  function rates(input: Record<string, unknown>, output: Record<string, unknown>): Partial<PricingRates> {
    const cache = record(input.cache)
    const result: Partial<PricingRates> = {}
    const values = { inputMicrosPerMillion: input.price, outputMicrosPerMillion: output.price, cacheReadMicrosPerMillion: cache.read, cacheCreationMicrosPerMillion: cacheWrite(cache.write) }
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) result[key as keyof PricingRates] = micros(value)
    }
    return result
  }
  function inputSchedule(value: Record<string, unknown>) {
    const text = record(value.text)
    const input = record(text.input)
    const output = record(text.output)
    const pricing = rates(input, output)
    const contextTiers: CatalogPricingInput["contextTiers"] = []
    if (!Array.isArray(input.overrides) && !Array.isArray(output.overrides)) return { pricing, contextTiers }
    // Last override wins per side at equal thresholds. Each replaces the previous
    // override against the base, while the other side keeps its active override.
    const steps = new Map<number, { input?: Record<string, unknown>; output?: Record<string, unknown> }>()
    for (const side of ["input", "output"] as const) {
      const overrides = side === "input" ? input.overrides : output.overrides
      if (!Array.isArray(overrides)) continue
      for (const raw of overrides) {
        const entry = record(raw)
        const tokens = threshold(entry.when)
        if (tokens === undefined) continue
        const step = steps.get(tokens) ?? {}
        step[side] = entry
        steps.set(tokens, step)
      }
    }
    let activeInput = input
    let activeOutput = output
    for (const [thresholdTokens, step] of [...steps].sort(([a], [b]) => a - b)) {
      if (step.input) activeInput = { ...input, ...step.input, cache: { ...record(input.cache), ...record(step.input.cache) } }
      if (step.output) activeOutput = { ...output, ...step.output }
      contextTiers.push({ id: `models-dev-context-${thresholdTokens}`, thresholdTokens, ...rates(activeInput, activeOutput) })
    }
    return { pricing, contextTiers }
  }
  const base = inputSchedule(cost)
  const tiers = new Map<string, CatalogPricingInput["serviceTiers"][number]>()
  for (const raw of Array.isArray(cost.multipliers) ? cost.multipliers : []) {
    const multiplier = record(raw)
    const when = record(multiplier.when)
    const rawTier = normalizeServiceTier(record(when.speed).equals ?? record(when.service_tier).equals)
    const serviceTier = when.speed === undefined && rawTier === "fast" ? "priority" : rawTier
    const factor = typeof multiplier.factor === "number" ? multiplier.factor : record(multiplier.factor).text
    if (Object.keys(when).length !== 1 || !serviceTier || typeof factor !== "number" || !Number.isFinite(factor) || factor < 0) continue
    const scale = (value: Partial<PricingRates>) => Object.fromEntries(Object.entries(value).map(([key, rate]) => [key, Math.round(rate * factor)])) as Partial<PricingRates>
    tiers.set(serviceTier, { serviceTier, multiplier: factor, ...scale(base.pricing), contextTiers: base.contextTiers.map(({ id, thresholdTokens, ...rates }) => ({ id, thresholdTokens, ...scale(rates) })) })
  }
  for (const mode of Object.values(record(record(detail.experimental).modes))) {
    const value = record(mode)
    const speed = value.speed ?? record(value.body).speed
    const rawTier = normalizeServiceTier(speed ?? value.service_tier ?? record(value.body).service_tier)
    const serviceTier = speed === undefined && rawTier === "fast" ? "priority" : rawTier
    if (serviceTier && record(value.cost).text) {
      const schedule = inputSchedule(record(value.cost))
      tiers.set(serviceTier, { serviceTier, ...schedule.pricing, contextTiers: schedule.contextTiers })
    }
  }
  return { ...base, serviceTiers: [...tiers.values()].sort((a, b) => a.serviceTier.localeCompare(b.serviceTier)) }
}
