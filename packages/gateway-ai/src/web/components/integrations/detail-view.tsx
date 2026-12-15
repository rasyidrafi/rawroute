import { ArrowLeftIcon } from "lucide-react"
import { Link } from "react-router"
import { DashboardPage } from "@rawroute/ui/page-layout"
import { Button } from "@rawroute/ui/button"
import { Card, CardContent } from "@rawroute/ui/card"
import { aiPagePaths as pagePaths } from "../../../contracts/pages"
import { integrationGuides, integrationSnippets, type IntegrationGuideId } from "./catalog"
import { IntegrationHeader, IntegrationKeyLink, IntegrationSnippet, useIntegrationBaseUrl } from "./shared"

export function IntegrationDetailView({ integration }: { integration: IntegrationGuideId }) {
  const guide = integrationGuides[integration]
  const baseUrl = useIntegrationBaseUrl()
  const [config, terminal] = integrationSnippets(integration, baseUrl)
  return <DashboardPage spacing="normal">
    <div><Button variant="ghost" nativeButton={false} role="link" className="-ml-3" render={<Link to={pagePaths.integrations} />}><ArrowLeftIcon data-icon="inline-start" />Back to integrations</Button></div>
    <Card>
    <IntegrationHeader guide={guide} />
    <CardContent><ol className="list-decimal space-y-6 pl-6 marker:font-medium">
      <li><h3 className="font-medium">Get a workspace key</h3><div className="mt-2"><IntegrationKeyLink /></div></li>
      <li><h3 className="font-medium">Configure your provider</h3>
        <p className="my-2 text-sm text-muted-foreground">Merge this example into <code>{guide.configPath}</code>. {guide.configHint} <Link className="underline" to={pagePaths.aliases}>Open Alias & Combos</Link></p>
        {config && <IntegrationSnippet {...config} />}
      </li>
      <li><h3 className="font-medium">Start {guide.name}</h3><p className="my-2 text-sm text-muted-foreground">{guide.launchHint}</p>{terminal && <IntegrationSnippet {...terminal} />}</li>
    </ol></CardContent>
    </Card>
  </DashboardPage>
}
