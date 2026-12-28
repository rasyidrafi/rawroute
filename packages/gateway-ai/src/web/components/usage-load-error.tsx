import { Button } from "@rawroute/ui/button"
import { DashboardPage } from "@rawroute/ui/page-layout"

export function UsageLoadError({ retry }: { retry: () => void }) {
  return <DashboardPage><div role="alert" className="space-y-3"><p>Unable to load usage. Try again.</p><Button variant="outline" onClick={retry}>Retry</Button></div></DashboardPage>
}
