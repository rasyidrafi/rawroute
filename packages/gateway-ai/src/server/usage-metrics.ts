import type { UsageMetrics } from "@zenmux/rosetta-ai/rawroute"
export { extractUsageMetrics, mergeUsage, type UsageMetrics } from "@zenmux/rosetta-ai/rawroute"
import type { PricingContextTier } from "../contracts/domain"
import type { ServiceTierContext } from "../contracts/service-tier"
import { selectServiceTierPricing, type TieredPricing } from "./service-tier-pricing"

export type UsageCompleteness = "complete" | "partial" | "missing"

function tokenCount(value: number | undefined) {
  if (value === undefined || value < 0) return 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value))
}

export function normalizeUsageMetrics(metrics: UsageMetrics | undefined) {
  const inputProvided = metrics?.input !== undefined && Number.isFinite(metrics.input) && metrics.input >= 0
  const outputProvided = metrics?.output !== undefined && Number.isFinite(metrics.output) && metrics.output >= 0
  const cacheReadProvided = metrics?.cached !== undefined && Number.isFinite(metrics.cached) && metrics.cached >= 0
  const cacheCreationProvided = metrics?.cacheCreation !== undefined && Number.isFinite(metrics.cacheCreation) && metrics.cacheCreation >= 0
  const inputTokens = tokenCount(inputProvided ? metrics!.input! : undefined)
  const outputTokens = tokenCount(outputProvided ? metrics!.output! : undefined)
  const cacheReadTokens = tokenCount(cacheReadProvided ? metrics!.cached! : undefined)
  const cacheCreationTokens = tokenCount(cacheCreationProvided ? metrics!.cacheCreation! : undefined)
  const usageAvailable = Boolean(metrics && (inputProvided || outputProvided || cacheReadProvided || cacheCreationProvided))
  const normalized = {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    totalTokens: Math.min(Number.MAX_SAFE_INTEGER, inputTokens + outputTokens),
    usageAvailable,
    cacheUsageKnown: inputProvided && cacheReadProvided,
    usageCompleteness: !usageAvailable ? "missing" as const : inputProvided && outputProvided ? "complete" as const : "partial" as const,
  }
  // Keep field presence available to the pricing calculation without writing
  // implementation-only flags into every UsageEvent document.
  Object.defineProperties(normalized, {
    cacheReadProvided: { value: cacheReadProvided, enumerable: false },
    cacheCreationProvided: { value: cacheCreationProvided, enumerable: false },
  })
  return normalized
}

export function calculateCostMicros(usage: ReturnType<typeof normalizeUsageMetrics>, pricing: TieredPricing | undefined, context: ServiceTierContext = {}) {
  const selection = selectServiceTierPricing(pricing, context)
  const selectedPricing = selection.rates
  if (!selectedPricing || !usage.usageAvailable) return { costMicros: 0, pricingConfidence: "unpriced" as const }
  let selectedTier: PricingContextTier | undefined
  for (const tier of selectedPricing.contextTiers || []) {
    if (Number.isSafeInteger(tier.thresholdTokens) && tier.thresholdTokens >= 0 && usage.inputTokens >= tier.thresholdTokens && (!selectedTier || tier.thresholdTokens > selectedTier.thresholdTokens)) selectedTier = tier
  }
  const rates = selectedTier || selectedPricing
  const billableInput = Math.max(usage.inputTokens - usage.cacheReadTokens - usage.cacheCreationTokens, 0)
  const validRate = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
  if (!validRate(rates.inputMicrosPerMillion) || !validRate(rates.outputMicrosPerMillion) || !validRate(rates.cacheReadMicrosPerMillion) || !validRate(rates.cacheCreationMicrosPerMillion)) {
    return { costMicros: 0, pricingConfidence: "unpriced" as const }
  }
  const inputRate = rates.inputMicrosPerMillion
  const outputRate = rates.outputMicrosPerMillion
  const cacheReadRate = rates.cacheReadMicrosPerMillion
  const cacheCreationRate = rates.cacheCreationMicrosPerMillion
  const cacheReadKnown = (usage as { cacheReadProvided?: boolean }).cacheReadProvided === true || cacheReadRate === 0
  const cacheCreationKnown = (usage as { cacheCreationProvided?: boolean }).cacheCreationProvided === true || cacheCreationRate === 0
  const rawCostMicros =
    (billableInput * inputRate +
      usage.cacheReadTokens * cacheReadRate +
      usage.cacheCreationTokens * cacheCreationRate +
      usage.outputTokens * outputRate) / 1_000_000
  const costMicros = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(Number.isFinite(rawCostMicros) ? rawCostMicros : 0)))
  return {
    costMicros,
    // A provider response with only one token side is useful for a lower-bound
    // estimate, but it is not an exact bill. Keeping this distinction prevents
    // missing input/output fields from being silently interpreted as zero.
    pricingConfidence: usage.usageCompleteness === "complete" && cacheReadKnown && cacheCreationKnown && !selection.assumed ? "exact" as const : "assumed" as const,
    pricingContextTier: selectedTier ? `context-${selectedTier.thresholdTokens}` : "standard",
    pricingServiceTier: selection.serviceTier,
  }
}
