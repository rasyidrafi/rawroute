import { lazy, type ReactElement } from "react"
import { useParams } from "react-router"
import type { aiPages } from "../contracts/pages"
import { UsageLimitsView } from "./components/usage-limits-view"
import { OverviewView } from "./components/overview-view"
import { RequestLogsView } from "./components/request-logs-view"
import { ImagesView } from "./components/images-view"
import { IntegrationsView } from "./components/integrations-view"
import { IntegrationDetailView } from "./components/integrations/detail-view"
import { ProviderApiKeyDetailView } from "./components/provider-api-key-detail-view"

const EndpointKeyView = lazy(() => import("./components/endpoint-key-view").then(module => ({ default: module.EndpointKeyView })))
const ProvidersView = lazy(() => import("./components/providers-view").then(module => ({ default: module.ProvidersView })))
const ProviderDetailView = lazy(() => import("./components/provider-detail-view").then(module => ({ default: module.ProviderDetailView })))
const AliasesView = lazy(() => import("./components/aliases-view").then(module => ({ default: module.AliasesView })))
const OverviewUsageView = lazy(() => import("./components/overview-usage-view").then(module => ({ default: module.OverviewUsageView })))
const KeyUsageView = lazy(() => import("./components/key-usage-view").then(module => ({ default: module.KeyUsageView })))
const RealtimeView = lazy(() => import("./components/realtime-view").then(module => ({ default: module.RealtimeView })))
const CallingGuide = lazy(() => import("./components/calling-guide").then(module => ({ default: module.CallingGuide })))
const BudgetsView = lazy(() => import("./components/budgets-view").then(module => ({ default: module.BudgetsView })))
const LinkedServersView = lazy(() => import("./components/linked-servers-view").then(module => ({ default: module.LinkedServersView })))

function ProviderPage() {
  const { providerId } = useParams()
  return <ProviderDetailView key={providerId} providerId={providerId || ""} />
}

export const aiViews = {
  overview: <OverviewView />,
  overviewUsage: <OverviewUsageView />,
  keyUsage: <KeyUsageView />,
  requestLogs: <RequestLogsView />,
  endpoint: <EndpointKeyView />,
  providers: <ProvidersView />,
  codex: <ProviderDetailView providerId="codex" />,
  provider: <ProviderPage />,
  providerApiKey: <ProviderApiKeyDetailView />,
  aliases: <AliasesView />,
  images: <ImagesView />,
  imagesGuide: <ImagesView guide />,
  integrations: <IntegrationsView />,
  integrationOpencode: <IntegrationDetailView integration="opencode" />,
  integrationCodex: <IntegrationDetailView integration="codex" />,
  usageLimits: <UsageLimitsView />,
  budgets: <BudgetsView />,
  linkedServers: <LinkedServersView />,
  realtime: <RealtimeView />,
  callingRealtime: <CallingGuide service="realtime" />,
  callingSkydive: <CallingGuide service="skydive" />,
  callingDictation: <CallingGuide service="dictation" />,
  callingSpeech: <CallingGuide service="speech" />,
} satisfies Record<keyof typeof aiPages, ReactElement>

export const PublicPage = lazy(() => import("./pages/public").then(module => ({ default: module.PublicPage })))
export const PublicKeyUsagePage = lazy(() => import("./pages/public-key-usage").then(module => ({ default: module.PublicKeyUsagePage })))
