export type RealtimeCallInfo = { model?: string; id: string; accountName: string; apiKeyName: string; apiKeyId: string; startedAt: number; status: "connecting" | "active" | "stopping" | "stop_failed" }
type Session = { close: () => void; signal: AbortSignal }
type Entry<T> = { owner: string; workspaceId: string; accountId: string; info: RealtimeCallInfo; value: T; claimed: boolean }

/** Reservations include pending calls and use the upstream account ID across workspaces. */
export function createRealtimeSessions<T extends Session>() {
  const entries = new Map<string, Entry<T>>()
  const accounts = new Set<string>()
  const lastAccount = new Map<string, string>()
  return {
    selectAccount<C extends { accountId?: string }>(workspaceId: string, candidates: readonly C[]): C | undefined {
      const unique = candidates.filter((candidate, index) => candidate.accountId && candidates.findIndex(other => other.accountId === candidate.accountId) === index)
      const previous = lastAccount.get(workspaceId)
      const start = previous ? (unique.findIndex(candidate => candidate.accountId === previous) + 1) % (unique.length || 1) : 0
      for (let offset = 0; offset < unique.length; offset++) {
        const candidate = unique[(start + offset) % unique.length]!
        if (!accounts.has(candidate.accountId!)) {
          lastAccount.set(workspaceId, candidate.accountId!)
          return candidate
        }
      }
      return undefined
    },
    reserve(id: string, owner: string, workspaceId: string, accountId: string, info: RealtimeCallInfo, value: T) {
      if (accounts.has(accountId) || entries.has(id)) return false
      accounts.add(accountId)
      entries.set(id, { owner, workspaceId, accountId, info, value, claimed: false })
      return true
    },
    /** Round-robin pick without exclusivity, for transports the upstream serves concurrently. */
    pickAccount<C extends { accountId?: string }>(workspaceId: string, candidates: readonly C[]): C | undefined {
      const unique = candidates.filter((candidate, index) => candidate.accountId && candidates.findIndex(other => other.accountId === candidate.accountId) === index)
      if (!unique.length) return undefined
      const previous = lastAccount.get(workspaceId)
      const start = previous ? (unique.findIndex(candidate => candidate.accountId === previous) + 1) % unique.length : 0
      const candidate = unique[start]!
      lastAccount.set(workspaceId, candidate.accountId!)
      return candidate
    },
    /** Register a call without holding the account, so concurrent calls can share it. */
    track(id: string, owner: string, workspaceId: string, info: RealtimeCallInfo, value: T) {
      if (entries.has(id)) return false
      entries.set(id, { owner, workspaceId, accountId: "", info, value, claimed: false })
      return true
    },
    setAccountName(id: string, accountName: string) {
      const entry = entries.get(id)
      if (entry) entry.info.accountName = accountName
    },
    switchAccount(id: string, accountId: string, accountName: string) {
      const entry = entries.get(id)
      if (!entry || accounts.has(accountId)) return false
      accounts.add(accountId)
      accounts.delete(entry.accountId)
      entry.accountId = accountId
      entry.info.accountName = accountName
      return true
    },
    delete(id: string) {
      const entry = entries.get(id)
      if (!entry) return
      entries.delete(id)
      accounts.delete(entry.accountId)
    },
    setStatus(id: string, status: RealtimeCallInfo["status"]) { const entry = entries.get(id); if (entry) entry.info.status = status },
    values(workspaceId: string) { return [...entries.values()].filter(entry => entry.workspaceId === workspaceId).map(entry => entry.value) },
    list(workspaceId: string) { return [...entries.values()].filter(entry => entry.workspaceId === workspaceId).map(entry => ({ ...entry.info })) },
    stop(workspaceId: string, id: string) {
      const entry = entries.get(id)
      if (!entry || entry.workspaceId !== workspaceId) return false
      entry.value.close()
      return true
    },
    owned(id: string, owner: string) {
      const entry = entries.get(id)
      return entry?.owner === owner ? entry.value : undefined
    },
    claim(id: string, owner: string): T | undefined {
      const entry = entries.get(id)
      if (!entry || entry.owner !== owner || entry.claimed || entry.value.signal.aborted || entry.info.status !== "active") return undefined
      entry.claimed = true
      return entry.value
    },
  }
}
