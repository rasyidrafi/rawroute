import type { Model, ModelOwnedPricingVersion, ModelPricingGroup, PricingContextTier, PricingRates, PricingServiceTier, Provider } from "./domain"

export interface ModelConfigurationPatch {
  protocolOverride?: Model["protocolOverride"] | null
  catalogReference?: Model["catalogReference"] | null
  /** Omit to retain; null clears both. Within an object, omit a field to retain it, null clears it; an empty payload also clears payload. */
  requestDefaults?: { serviceTier?: string | null; reasoning?: NonNullable<Model["requestDefaults"]>["reasoning"] | null; payload?: Record<string, unknown> | null } | null
  pricing?: { rates: PricingRates; contextTiers: PricingContextTier[]; serviceTiers: PricingServiceTier[] }
}
export interface ModelConfigurationTarget { providerId: string; modelId: string }
/** State displayed in a bulk review; null means no link or active price. */
export interface ReviewedModelConfiguration extends ModelConfigurationTarget {
  expected: { catalogReference: Pick<NonNullable<Model["catalogReference"]>, "source" | "id"> | null; pricingVersionId: string | null }
  patch: ModelConfigurationPatch
}
export interface ModelEditorIdentity {
  name?: string
  upstreamModel?: string
  gatewayModelId?: string
  enabled?: boolean
}
export type ModelEditorSave =
  | { targets: ModelConfigurationTarget[]; patch: ModelConfigurationPatch }
  | { reviewedTargets: ReviewedModelConfiguration[] }
  | { providerId: string; modelId?: string; repriceFromVersion?: string | null; identity: ModelEditorIdentity; patch: ModelConfigurationPatch }
/** Active USD rates per 1M tokens; list rates are present only during a promotion. */
export interface ModelPriceSummary {
  inputMicrosPerMillion: number
  outputMicrosPerMillion: number
  listInputMicrosPerMillion?: number
  listOutputMicrosPerMillion?: number
  promotionEndsAt?: string
}
export interface ModelEditorList { providers: Provider[]; models: Model[]; groups: ModelPricingGroup[]; prices: Record<string, ModelPriceSummary> }
export interface ModelEditorDetail { model: Model; versions: ModelOwnedPricingVersion[]; currentVersion: ModelOwnedPricingVersion | null }
