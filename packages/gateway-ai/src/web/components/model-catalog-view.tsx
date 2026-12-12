import useSWR from "swr"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import type { ModelEditorList } from "../../contracts/model-editor"
import { DashboardPage } from "@rawroute/ui/page-layout"
import { LoadError } from "@rawroute/ui/resource-feedback"
import { AiContentSkeleton } from "../skeletons"
import { RoutingModels } from "./routing-models"

export function ModelCatalogView() {
  const { workspaceId } = useDashboardApi()
  const { data, error, isLoading, isValidating, mutate } = useSWR<ModelEditorList>("/api/admin/model-editor")
  if (error) return <LoadError title="Models unavailable" error={error} retrying={isValidating} onRetry={() => void mutate()} />
  if (isLoading || !data) return <AiContentSkeleton variant="model-catalog" />
  return <DashboardPage><RoutingModels key={workspaceId} data={data} refresh={async () => { await mutate() }} /></DashboardPage>
}
