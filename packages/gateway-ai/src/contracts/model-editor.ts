import type { Model, ModelOwnedPricingVersion, PricingContextTier, PricingRates, PricingServiceTier } from "./domain"

export interface ModelConfigurationPatch {
  protocolOverride?: Model["protocolOverride"] | null
  catalogReference?: Model["catalogReference"] | null
  /** Omit to retain; null clears both. Within an object, omit a field to retain it, null clears it; an empty payload also clears payload. */
  requestDefaults?: { serviceTier?: string | null; reasoning?: NonNullable<Model["requestDefaults"]>["reasoning"] | null; payload?: Record<string, unknown> | null } | null
  pricing?: { rates: PricingRates; contextTiers: PricingContextTier[]; serviceTiers: PricingServiceTier[] }
}
export interface ModelEditorIdentity {
  name?: string
  upstreamModel?: string
  gatewayModelId?: string
  enabled?: boolean
}
export type ModelEditorSave = { providerId: string; modelId?: string; repriceFromVersion?: string | null; identity: ModelEditorIdentity; patch: ModelConfigurationPatch }
/** Active USD rates per 1M tokens; list rates are present only during a promotion. */
export interface ModelPriceSummary {
  inputMicrosPerMillion: number
  outputMicrosPerMillion: number
  listInputMicrosPerMillion?: number
  listOutputMicrosPerMillion?: number
  promotionEndsAt?: string
}
export interface ModelEditorDetail { model: Model; versions: ModelOwnedPricingVersion[]; currentVersion: ModelOwnedPricingVersion | null }
