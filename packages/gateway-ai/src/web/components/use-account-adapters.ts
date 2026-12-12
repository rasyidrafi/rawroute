import { useWorkspace } from "@rawroute/platform/web/workspace-provider"
import { createApiClient } from "@rawroute/platform/web/api"
import useSWR from "swr"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import type { AccountAdapter } from "../../contracts/provider-detection"

export function useAccountAdapters() {
  const { fetcher, workspaceId } = useDashboardApi()
  const { data, error } = useSWR<AccountAdapter[]>([workspaceId, "account-adapters"], () => fetcher("/api/admin/providers?accountAdapters=1"), { refreshInterval: 30000 })
  return !error && Array.isArray(data) ? data : []
}

export function useBridgeAvailability() {
  const { workspace } = useWorkspace()
  const id = workspace?.id
  const { data, error } = useSWR<AccountAdapter[]>(id ? [id, "account-adapters"] : null,
    () => createApiClient(id).fetcher("/api/admin/providers?accountAdapters=1"), { refreshInterval: 30000 })
  return !error && !!data?.length
}
