import { detectKnownProvider, isVerifiedKenariOrigin } from "../../contracts/provider-detection"
import type { Provider } from "../../contracts/domain"
import type { ProviderAccountDetail, ProviderAccountSection, ProviderAccountSectionError } from "../../contracts/provider-account"
import { fetchKenariAccount, KenariError, KenariKeyNotAllowedError } from "./kenari"

export { setKenariFetchForTests } from "./kenari"

const unknownSections: Record<ProviderAccountSection, "unavailable"> = { balance: "unavailable", quota: "unavailable", usage: "unavailable" }

/** Bearer authentication and canonical Kenari origin are both required. Account endpoints are fixed; provider baseUrl is never used to build them. */
export function providerAccountAdapter(provider: Provider) {
  return provider.authType === "bearer" && detectKnownProvider(provider.baseUrl)?.id === "kenari" && isVerifiedKenariOrigin(provider.baseUrl) && provider.prefix !== "codex" ? fetchKenariAccount : undefined
}

export const SHARED_ACCOUNT_NOTE = "Account data visible to this key. Other keys from the same account can show the same figures."

export async function buildProviderAccountDetail(
  provider: Provider,
  apiKey: { id: string; name: string; enabled: boolean; createdAt: string },
  secret: string,
  pending?: Promise<import("./kenari").KenariAccountResult>,
): Promise<ProviderAccountDetail> {
  const base = {
    provider: { id: provider.id, name: provider.name, prefix: provider.prefix },
    apiKey,
    sharedAccountNote: SHARED_ACCOUNT_NOTE,
    fetchedAt: new Date().toISOString(),
  }
  const adapter = providerAccountAdapter(provider)
  if (!adapter) return { ...base, status: "unsupported", message: "This provider does not offer an account overview.", sections: unknownSections, sectionErrors: [], partial: false }
  try {
    const { account, sections, sectionErrors, partial } = await (pending ?? adapter(secret))
    return { ...base, status: "supported", account, sections, sectionErrors, partial }
  } catch (error) {
    const sectionErrors: ProviderAccountSectionError[] = []
    if (error instanceof KenariKeyNotAllowedError) {
      return { ...base, status: "error", message: "This key cannot read account data. An unrestricted key from the account is required.", sections: unknownSections, sectionErrors, partial: false }
    }
    if (error instanceof KenariError) {
      return { ...base, status: "error", message: error.message, sections: unknownSections, sectionErrors, partial: false }
    }
    return { ...base, status: "error", message: "Unable to read account data from Kenari.", sections: unknownSections, sectionErrors, partial: false }
  }
}
