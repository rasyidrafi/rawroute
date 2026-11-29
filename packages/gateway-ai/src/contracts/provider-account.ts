/**
 * Neutral presentation model for a provider account as visible to one API key.
 * Every field is optional: providers fill what their API exposes, and the UI
 * omits what is absent instead of inventing values.
 */
export interface ProviderAccountUsageWindow {
  start: string
  end: string
}

export interface ProviderAccountQuotaWindow {
  label: string
  used?: string
  limit?: string
  percent: number
  resets?: string
  status?: "exhausted" | "disabled" | "not-started"
}

export type ProviderAccountSection = "balance" | "quota" | "usage"
export type ProviderAccountSectionStatus = "success" | "unavailable"

export type ProviderAccountSectionErrorCode =
  | "restricted_key_not_allowed"
  | "shared_key_not_allowed"
  | "rate_limit_exceeded"
  | "internal_error"
  | "malformed_response"

export interface ProviderAccountSectionError {
  section: ProviderAccountSection
  status: number
  code?: ProviderAccountSectionErrorCode
  message: string
}

export interface ProviderAccount {
  plan?: string
  currency?: string
  available?: string
  balance?: string
  reserved?: string
  windows?: ProviderAccountQuotaWindow[]
  requests?: string
  inputTokens?: string
  outputTokens?: string
  catalogValue?: string
  charge?: string
  models?: { name: string; requests: string; share: number }[]
  usageScope?: "visible-to-key"
  usageWindow?: ProviderAccountUsageWindow
}

export type ProviderAccountStatus = "supported" | "unsupported" | "error"

export type ProviderAccountDetail = {
  provider: { id: string; name: string; prefix: string }
  apiKey: { id: string; name: string; enabled: boolean; createdAt: string }
  /** The upstream account data accessible to this key; keys may share it. */
  sharedAccountNote: string
  status: ProviderAccountStatus
  /** Sanitized message for unsupported or error states. Never an upstream body. */
  message?: string
  account?: ProviderAccount
  sections: Record<ProviderAccountSection, ProviderAccountSectionStatus>
  sectionErrors: ProviderAccountSectionError[]
  partial: boolean
  fetchedAt?: string
}
