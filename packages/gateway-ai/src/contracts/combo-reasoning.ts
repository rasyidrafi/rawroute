import type { ComboMember, ModelCombo } from "./domain"
import { checkedPayload } from "./request-transforms"
import { sortedJsonValue, normalizeComboCustomPayload as combo, normalizeModelDefaultPayload as defaults } from "@zenmux/rosetta-ai/rawroute/policy"

export const normalizeComboCustomPayload = checkedPayload(combo)
export const normalizeModelDefaultPayload = checkedPayload(defaults)

export {
  applyComboMemberPolicy, applyReasoningOverride, cleanReasoningEffort, comboCustomPayloadMaxBytes,
  comboCustomPayloadMaxDepth,
  protectedComboPayloadFields, standardReasoningEfforts, stripReasoningFields,
} from "@zenmux/rosetta-ai/rawroute/policy"

export function comboMembers(combo: Pick<ModelCombo, "members">): ComboMember[] {
  return combo.members
}

export function memberPolicyConfigHash(member: Pick<ComboMember, "modelId" | "sharedModelId" | "reasoning" | "serviceTier" | "customPayload">) {
  const config: unknown[] = [member.modelId, member.reasoning?.mode || "provider-default", member.reasoning?.effort || "", sortedJsonValue(member.customPayload || {}), ...(member.sharedModelId ? [member.sharedModelId] : [])]
  if (member.serviceTier) config.push("service-tier", member.serviceTier)
  return JSON.stringify(config)
}
