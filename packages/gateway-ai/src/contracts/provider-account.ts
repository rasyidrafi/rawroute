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
  /** Numeric amounts are only exposed for quotas scoped to this key. */
  amounts?: { unit: string; used: number; limit: number }
  used?: string
  limit?: string
  percent?: number
  remaining?: string
  resets?: string
  expiresText?: string
  status?: "exhausted" | "disabled" | "not-started"
}

export type ProviderAccountSection = "balance" | "quota" | "usage" | "access" | "offers"
export type ProviderAccountSectionStatus = "success" | "unavailable"

export type ProviderAccountSectionErrorCode =
  | "restricted_key_not_allowed"
  | "shared_key_not_allowed"
  | "rate_limit_exceeded"
  | "internal_error"
  | "session_rejected"
  | "summary_unavailable"
  | "malformed_response"

export interface ProviderAccountSectionError {
  section: ProviderAccountSection
  status: number
  code?: ProviderAccountSectionErrorCode
  message: string
}

export interface ProviderAccountOffer {
  name: string
  state: "unavailable" | "claimable" | "joined" | "automatic"
  endsAt: string
  daily?: { limit: number; remaining: number; resets: string; staleAt: string }
  models: string[]
  percent?: number
}

export interface ProviderAccount {
  plan?: string
  periodEndsAt?: string
  note?: string
  offers?: ProviderAccountOffer[]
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
  accessibleModels?: string[]
  usageScope?: "visible-to-key" | "organization"
  usageWindow?: ProviderAccountUsageWindow
}

export type ProviderAccountStatus = "supported" | "unsupported" | "error"

export type ProviderAccountDetail = {
  provider: { id: string; name: string; prefix: string }
  apiKey: { id: string; name: string; enabled: boolean; createdAt: string }
  /** The upstream account data accessible to this key; keys may share it. */
  sharedAccountNote: string
  status: ProviderAccountStatus
  confirmation?: { id: string; hostname: string; revision: string }
  /** Sanitized message for unsupported or error states. Never an upstream body. */
  message?: string
  account?: ProviderAccount
  sections: Record<"balance" | "quota" | "usage", ProviderAccountSectionStatus> & Partial<Record<"access" | "offers", ProviderAccountSectionStatus>>
  provenance?: Partial<Record<ProviderAccountSection, {
    access: "inference" | "management" | "session" | "public" | "snapshot"
    scope: "provider" | "organization" | "account" | "key"
    capturedAt: string
  }>>
  sectionErrors: ProviderAccountSectionError[]
  partial: boolean
  fetchedAt?: string
}
