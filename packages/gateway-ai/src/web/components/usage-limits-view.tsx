import useSWR from "swr"
import { LoadError, NotFoundState } from "@rawroute/ui/resource-feedback"
import type { ProviderAccountDetail } from "../../contracts/provider-account"
import { aiPagePaths } from "../../contracts/pages"
import { UsageLimitsContent } from "./usage-limits-content"

export function UsageLimitsView() {
  const { data, error, mutate, isValidating } = useSWR<{ available: boolean; details?: ProviderAccountDetail[] }>("/api/admin/providers?usageLimits=1")
  if (error) return <LoadError title="Usage unavailable" error={error} retrying={isValidating} onRetry={() => void mutate()} />
  if (data && !data.available) return <NotFoundState label="Usage & Limits unavailable" backHref={aiPagePaths.providers} backLabel="Back to providers" />
  return <UsageLimitsContent details={data?.details} />
}
