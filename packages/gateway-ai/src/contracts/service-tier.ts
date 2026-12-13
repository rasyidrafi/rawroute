import type { PricingServiceTier } from "./domain"
import { normalizeServiceTier } from "@zenmux/rosetta-ai/rawroute/policy"

export { normalizeServiceTier, requestServiceTier, serviceTierProfile, type ServiceTierProfile } from "@zenmux/rosetta-ai/rawroute/policy"

export type ServiceTierContext = { protocolConverted?: boolean; requestedServiceTier?: string; sentServiceTier?: string; effectiveServiceTier?: string }

export function serviceTierLabel(tier: string) {
  return ({ default: "Standard", standard: "Standard", priority: "Fast (OpenAI)", fast: "Fast (Anthropic)", ultrafast: "Ultrafast", flex: "Flex", auto: "Auto" } as Record<string, string>)[tier] || tier
}

/** A Standard response does not cancel an explicit non-Standard request to the provider. */
export function selectServiceTier(context: ServiceTierContext) {
  const sent = normalizeServiceTier(context.sentServiceTier)
  const requested = context.protocolConverted ? sent : normalizeServiceTier(context.requestedServiceTier)
  const reported = normalizeServiceTier(context.effectiveServiceTier)
  const effective = reported === "auto" ? undefined : reported
  if ((effective === "default" || effective === "standard") && requested && !["default", "standard", "auto"].includes(requested)) {
    return { tier: requested, source: context.protocolConverted ? "gateway payload" as const : "user payload" as const }
  }
  if (effective) return { tier: effective, source: "upstream response" as const }
  if (sent) return { tier: sent, source: "gateway payload" as const }
  return { tier: requested, source: requested ? "user payload" as const : "not recorded" as const }
}

/** Catalog refresh cannot silently overwrite user-owned rates or multipliers. */
export function mergeCatalogServiceTiers(current: PricingServiceTier[] = [], catalog: PricingServiceTier[] = []) {
  const merged = new Map(current.map(tier => [tier.serviceTier, tier]))
  for (const tier of catalog) if (merged.get(tier.serviceTier)?.source !== "custom") merged.set(tier.serviceTier, { ...tier, source: "catalog" })
  return [...merged.values()].sort((a, b) => a.serviceTier.localeCompare(b.serviceTier))
}
