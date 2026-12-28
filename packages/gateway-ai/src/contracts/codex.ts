export const codexBaseUrl = "https://chatgpt.com/backend-api/codex"

export interface CodexQuotaWindow { usedPercent: number; remainingPercent: number; resetAt?: string }
export interface CodexDisplayQuotaWindow { source: "primary" | "secondary"; windowSeconds?: number; remainingPercent?: number; resetAt?: string; resetEstimated?: boolean }
export interface CodexResetCredit { id: string; status: string; grantedAt?: string; expiresAt?: string }
export interface CodexUsageSnapshot {
  planType?: string
  resetCredits?: CodexResetCredit[]
  resetCreditsError?: string
  fiveHour: CodexQuotaWindow | null
  weekly: CodexQuotaWindow | null
  displayWindows?: CodexDisplayQuotaWindow[]
  unusedResetCredits?: number
}
export interface CodexUsageResult extends CodexUsageSnapshot {
  subscription?: CodexSubscription
  fetchedAt: string | null
  stale: boolean
  refreshPending?: boolean
  error?: string
  reauthRequired?: boolean
}
export interface CodexAutoRedeemSettings {
  expiryEnabled: boolean
  weeklyExhaustionEnabled: boolean
}
export type CodexResetCoordinatorPhase = "idle" | "checking" | "pending" | "unknown" | "redeemed" | "deleting"
export interface CodexAutoRedeemAccountStatus {
  phase: CodexResetCoordinatorPhase
  lastCheckedAt?: string
  lastAttemptAt?: string
  requestId?: string
  lastMessage?: string
  creditExpiresAt?: string
}
export type CodexAutoRedeemResponse = {
  settings: CodexAutoRedeemSettings
  accounts: Record<string, CodexAutoRedeemAccountStatus>
}
export type CodexDiscoveryStatus = { attemptedAt: string; succeededAt?: string; error?: string; added: number; skipped: number }

export interface CodexSubscription {
  plan?: string
  active?: boolean
  renews?: boolean
  delinquent?: boolean
  periodEnd?: string
  graceEnd?: string
  dueAt?: string
  inferredDue?: boolean
}
