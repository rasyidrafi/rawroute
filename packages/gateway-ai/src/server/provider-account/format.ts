import type { ProviderAccount, ProviderAccountQuotaWindow } from "../../contracts/provider-account"

const counts = new Intl.NumberFormat("en-US")
const tokens = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 })

function amount(value: unknown, unit?: string) {
  let digits: string
  if (typeof value === "string" && /^-?\d{1,30}(?:\.\d{1,20})?$/.test(value)) {
    const [whole, fraction] = value.split(".")
    const decimals = fraction?.replace(/0+$/, "")
    digits = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (decimals ? "." + decimals.padEnd(2, "0") : "")
  } else if (typeof value === "number" && Number.isFinite(value)) {
    digits = value.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 9 })
  } else return undefined
  if (unit === "IDR") return digits.replace(/^(-?)/, "$1Rp ")
  return unit ? `${digits} ${unit}` : digits
}

function count(value: unknown, formatter = counts) {
  return typeof value === "number" && Number.isFinite(value) ? formatter.format(value) : undefined
}

type WireWindow = Omit<ProviderAccountQuotaWindow, "used" | "limit" | "remaining"> & {
  unit?: string; used?: number; limit?: number; remaining?: number
}

type WireAccount = Pick<ProviderAccount, "plan" | "periodEndsAt" | "note" | "offers" | "currency" | "usageScope" | "usageWindow" | "accessibleModels"> & {
  available?: number | string; balance?: number | string; reserved?: number | string
  requests?: number; inputTokens?: number; outputTokens?: number
  charge?: number; catalogValue?: number
  windows?: WireWindow[]
  models?: { name: string; requests: number; share: number }[]
}

export function formatAccount(data: WireAccount, keyQuota = false): ProviderAccount {
  const { currency, plan, periodEndsAt, note, offers, usageScope, usageWindow } = data
  return {
    currency, plan, periodEndsAt, note, offers, usageScope, usageWindow,
    accessibleModels: data.accessibleModels?.filter(id => typeof id === "string"),
    available: amount(data.available, currency),
    balance: amount(data.balance, currency),
    reserved: amount(data.reserved, currency),
    charge: amount(data.charge, currency),
    catalogValue: amount(data.catalogValue, currency),
    requests: count(data.requests),
    inputTokens: count(data.inputTokens, tokens),
    outputTokens: count(data.outputTokens, tokens),
    windows: data.windows?.map(({ label, percent, status, resets, expiresText, unit = currency, used, limit, remaining }) => {
      if (used === undefined && typeof limit === "number" && typeof remaining === "number") used = limit - remaining
      const amounts = keyQuota && unit && typeof used === "number" && typeof limit === "number" ? { unit, used, limit } : undefined
      if (percent === undefined && typeof used === "number" && typeof limit === "number" && limit > 0) percent = Math.floor(1000 * used / limit) / 10
      return {
        label, status, resets, expiresText, amounts, percent: typeof percent === "number" ? Math.min(100, Math.max(0, percent)) : undefined,
        used: amount(used, unit), limit: amount(limit, unit), remaining: amount(remaining, unit),
      }
    }),
    models: data.models?.flatMap(({ name, requests, share }) => {
      const formatted = count(requests)
      return formatted ? [{ name, requests: formatted, share }] : []
    }),
  }
}
