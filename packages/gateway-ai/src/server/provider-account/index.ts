import { currentWorkspaceId } from "@rawroute/platform/server/workspace-context"
import { formatAccount } from "./format"
import type { AccountAdapter } from "../../contracts/provider-detection"
import type { ProviderAccountDetail } from "../../contracts/provider-account"

const endpoint = "http://localhost/v1/account"
function contextHeaders() {
  return { "Cache-Control": "no-store", "X-Workspace-Id": currentWorkspaceId() }
}

export async function accountAdapters(): Promise<AccountAdapter[]> {
  const unix = process.env.RAWROUTE_BRIDGE_SOCKET
  if (!unix) return []
  try {
    const response = await fetch(endpoint + "/providers", { unix, headers: contextHeaders(), redirect: "error", signal: AbortSignal.timeout(1500) })
    if (!response.ok) return []
    const data = await response.json()
    return Array.isArray(data) ? data.filter(a => a && typeof a.id === "string" && typeof a.name === "string"
      && (a.credential === "inference" || (a.credential === "bridge" && Array.isArray(a.targets) &&
        a.targets.every((t: { providerId: string; apiKeyId: string }) => t && typeof t.providerId === "string" && typeof t.apiKeyId === "string")))
      && typeof a.hostname === "string" && Array.isArray(a.rules) && a.rules.every((r: AccountAdapter["rules"][number]) =>
        r && typeof r.path === "string" && Array.isArray(r.protocols) && Array.isArray(r.auth))) : []
  } catch {
    return []
  }
}

type Result = Pick<ProviderAccountDetail, "status" | "message" | "account" | "sections" | "sectionErrors" | "partial" | "confirmation" | "provenance">
export function unavailable(status: "unsupported" | "error", message: string): Result {
  return { status, message, sections: { balance: "unavailable", quota: "unavailable", usage: "unavailable" }, partial: false, sectionErrors: [] }
}

export async function readAccount(adapter: AccountAdapter, secret: string, target: { providerId: string; apiKeyId: string }): Promise<Result> {
  const unix = process.env.RAWROUTE_BRIDGE_SOCKET
  const failure = unavailable("error", "Unable to read account data from the provider.")
  if (!unix) return failure
  try {
    const response = await fetch(endpoint, {
      unix, method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: {
        ...contextHeaders(), "X-Account-Provider": adapter.id,
        "X-Provider-Id": target.providerId, "X-Key-Id": target.apiKeyId,
        ...(adapter.credential === "inference" ? { Authorization: `Bearer ${secret}` }
          : { "X-Key-Digest": Bun.SHA256.hash(secret, "hex") }),
      },
    })
    if (!response.ok) {
      const error = await response.json()
      return typeof error?.message === "string" && !error.message.includes(secret) ? unavailable("error", error.message) : failure
    }
    const data = await response.json()
    if (JSON.stringify(data).includes(secret)) return failure
    const { account, sections, sectionErrors, partial, provenance } = data
    if (!account || typeof account !== "object" || !sections || !Array.isArray(sectionErrors)) return failure
    return { status: "supported", account: formatAccount(account, provenance?.quota?.scope === "key"), provenance, sections, sectionErrors, partial: partial === true }
  } catch {
    return failure
  }
}
