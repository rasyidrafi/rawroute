import { useState } from "react"
import { ArrowLeftIcon, RefreshCwIcon } from "lucide-react"
import { Link, useParams } from "react-router"
import useSWR, { unstable_serialize, useSWRConfig } from "swr"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { ApiRequestError } from "@rawroute/platform/web/api"
import { DashboardPage } from "@rawroute/ui/page-layout"
import { Alert, AlertDescription } from "@rawroute/ui/alert"
import { Button } from "@rawroute/ui/button"
import { LoadingSpinner } from "@rawroute/ui/loading-spinner"
import { LoadError, NotFoundState } from "@rawroute/ui/resource-feedback"
import { AiContentSkeleton as DashboardContentSkeleton } from "../skeletons"
import type { ProviderAccountDetail } from "../../contracts/provider-account"
import { providerPagePath } from "../../contracts/pages"
import { ProviderAccountOverview } from "./provider-account-overview"

const accountKey = (providerId: string, apiKeyId: string) => `/api/admin/providers/${encodeURIComponent(providerId)}/api-keys/${encodeURIComponent(apiKeyId)}/account`
const PROVIDER_API_KEY_ACCOUNT_INVALIDATION = "provider-api-key-account:invalidated"

export function providerApiKeyAccountGenerationCacheKey(workspaceId: string | null, providerId: string, apiKeyId: string) {
  return [workspaceId || "workspace", PROVIDER_API_KEY_ACCOUNT_INVALIDATION, providerId, apiKeyId]
}

export function ProviderApiKeyDetailView() {
  const { providerId = "", apiKeyId = "" } = useParams()
  const { workspaceId } = useDashboardApi()
  return <ProviderApiKeyDetailContent workspaceId={workspaceId} providerId={providerId} apiKeyId={apiKeyId} />
}

export function useProviderApiKeyAccountGeneration(workspaceId: string | null, providerId: string, apiKeyId: string) {
  const { cache } = useSWRConfig()
  const generationKey = providerApiKeyAccountGenerationCacheKey(workspaceId, providerId, apiKeyId)
  const serializedGenerationKey = unstable_serialize(generationKey)
  const { data: generation } = useSWR<string>(generationKey, async () => cache.get(serializedGenerationKey)?.data ?? "initial", { revalidateOnFocus: false, revalidateOnReconnect: false, dedupingInterval: 0, keepPreviousData: false })
  return { generation: generation ?? "initial" }
}

export function ProviderApiKeyDetailContent({ workspaceId, providerId, apiKeyId }: { workspaceId: string | null; providerId: string; apiKeyId: string }) {
  const { fetcher, apiPost } = useDashboardApi()
  const { generation } = useProviderApiKeyAccountGeneration(workspaceId, providerId, apiKeyId)
  const swrKey = workspaceId ? [workspaceId, "provider-api-key-account", providerId, apiKeyId, generation] as const : null
  const { data, error, isLoading, isValidating, mutate } = useSWR<ProviderAccountDetail>(swrKey, () => fetcher(accountKey(providerId, apiKeyId)), { revalidateOnFocus: false, dedupingInterval: 0, keepPreviousData: false })
  const [refreshing, setRefreshing] = useState(false)
  const refresh = () => { setRefreshing(true); return mutate().finally(() => setRefreshing(false)) }
  const busy = refreshing || isValidating

  if (error instanceof ApiRequestError && error.status === 404) {
    return <NotFoundState label="API key not found" backHref={providerPagePath(providerId)} backLabel="Back to provider" />
  }
  if (data === undefined && (isLoading || !error)) return <DashboardContentSkeleton variant="provider-key-detail" />
  if (data === undefined) return <LoadError title="Account unavailable" error={error instanceof Error ? error : new Error("Unable to read account data.")} retrying={busy} onRetry={() => void refresh()} />
  if (data.status === "unsupported" && !data.confirmation) return <NotFoundState label="Account overview unavailable" backHref={providerPagePath(providerId)} backLabel="Back to provider" />
  if (data.confirmation) return <DashboardPage>
    <ApiKeyHeading providerId={providerId} title={data.apiKey.name} refreshing={busy} onRefresh={refresh} />
    <Alert><AlertDescription>
      This provider uses a custom URL. Reading the linked account will send this key to {data.confirmation.hostname}.
      <Button disabled={busy} onClick={() => {
        setRefreshing(true)
        void mutate(apiPost<ProviderAccountDetail>(accountKey(providerId, apiKeyId), data.confirmation), { revalidate: false })
          .catch(() => refresh()).finally(() => setRefreshing(false))
      }}>Send key and read account</Button>
    </AlertDescription></Alert>
  </DashboardPage>
  return <DashboardPage>
    <ApiKeyHeading providerId={providerId} title={data.apiKey.name} refreshing={busy} onRefresh={refresh} />
    {error ? <Alert variant="destructive"><AlertDescription>Account refresh failed. Try again.</AlertDescription></Alert> : <AccountBody data={data} refreshing={refreshing} />}
  </DashboardPage>
}

function AccountBody({ data, refreshing }: { data: ProviderAccountDetail; refreshing: boolean }) {
  if (data.status === "supported" && data.account) return <ProviderAccountOverview account={data.account} provenance={data.provenance} fetchedAt={data.fetchedAt} sectionErrors={data.sectionErrors} refreshing={refreshing} />
  if (data.status === "unsupported") return <Alert><AlertDescription>{data.message ?? "This provider does not offer an account overview."}</AlertDescription></Alert>
  return <Alert variant="destructive"><AlertDescription>{data.message ?? "Unable to read account data."}</AlertDescription></Alert>
}

function ApiKeyHeading({ providerId, title, refreshing, onRefresh }: { providerId: string; title?: string; refreshing: boolean; onRefresh: () => Promise<unknown> }) {
  return <div>
    <Button nativeButton={false} variant="ghost" className="-ml-3 mb-3" render={<Link to={providerPagePath(providerId)} />}><ArrowLeftIcon />Back to provider</Button>
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight">{title ?? "API key"}</h2>
      </div>
      <Button variant="outline" size="sm" disabled={refreshing} onClick={() => void onRefresh()}>{refreshing ? <LoadingSpinner /> : <RefreshCwIcon data-icon="inline-start" />}Refresh</Button>
    </div>
  </div>
}
