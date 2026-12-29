import { realtimeRelay } from "./realtime-relay"
import { initializeGatewayIdentity, identitySigningChanged } from "./store"
import { aiDocumentIntegration, initializeAiPersistence } from "./local-db"
import { cleanupAiWorkspaceResources } from "./workspace-cleanup"
import { authenticateProxyKey } from "./auth"
import { startCodexResetAutomation, stopCodexResetAutomation } from "./codex/reset"
import { scheduleCodexModelRefresh } from "./codex/model-refresh"
import { listProviders } from "./store"
import { drainGatewayExecutions } from "./gateway/admission"
import { mapConcurrent } from "@rawroute/platform/server/concurrency"
import { listWorkspaces } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import type { GatewayAuthentication } from "@rawroute/platform/contracts/request-identity"
import { scheduleRepricingJobs } from "./model-pricing"

import { scheduleWorkspaceTask } from "@rawroute/platform/server/background-tasks"
import { bridgeCatalogIds, IncompleteBridgeCatalog } from "./models-dev"
import { applyProviderCatalog } from "./catalog-sync"
import { startSyncWorker } from "./sync/scheduler"

const bridgeEnabled = Boolean(process.env.RAWROUTE_BRIDGE_SOCKET || process.env.RAWROUTE_BRIDGE_URL)
const syncInterval = 6 * 60 * 60 * 1000
let catalogTimer: ReturnType<typeof setInterval> | undefined
let stopSyncWorker: (() => Promise<void>) | undefined
function scheduleCatalogSync() {
  return scheduleWorkspaceTask("catalog-sync", async () => {
    const providers = await listProviders()
    await mapConcurrent(providers, 2, async provider => {
      const link = provider.catalogLink
      if (!link || Date.now() - Date.parse(link.lastSyncedAt) < (bridgeEnabled && bridgeCatalogIds.has(link.providerId) ? 300_000 : syncInterval)) return
      try {
        await applyProviderCatalog(provider, { action: "sync", providerId: link.providerId, autoEnable: link.autoEnable, autoDelete: link.autoDelete ?? false })
      } catch (error) {
        if (!(error instanceof IncompleteBridgeCatalog)) throw error
      }
    })
  })
}

async function startAiServer() {
  await mapConcurrent((await listWorkspaces()).filter(workspace => workspace.status === "active"), 4, workspace => runInWorkspace(workspace, async () => {
    scheduleRepricingJobs()
    void scheduleCatalogSync()
    if ((await listProviders()).some(provider => provider.prefix === "codex")) scheduleCodexModelRefresh(true)
  }))
  catalogTimer = setInterval(() => {
    void listWorkspaces().then(workspaces => {
      for (const workspace of workspaces) if (workspace.status === "active") runInWorkspace(workspace, scheduleCatalogSync)
    }).catch(() => { /* Retry on the next scheduled check. */ })
  }, bridgeEnabled ? 60_000 : 15 * 60 * 1000)
  await stopSyncWorker?.()
  // A deployment candidate must not publish remotely before it is committed.
  if (process.env.RAWROUTE_SYNC_STAGED !== "1") stopSyncWorker = startSyncWorker()
  startCodexResetAutomation()
}

async function drainAiServer() {
  await stopSyncWorker?.()
  stopSyncWorker = undefined
  await drainGatewayExecutions()
}

async function stopAiServer() {
  clearInterval(catalogTimer)
  await stopSyncWorker?.()
  stopSyncWorker = undefined
  await stopCodexResetAutomation()
  await drainGatewayExecutions()
}

/** Explicit integration surface: no mutable repository or transport secrets escape. */
export const aiServer = {
  realtime: realtimeRelay(),
  drain: drainAiServer,
  documentIntegration: aiDocumentIntegration,
  initializePersistence: initializeAiPersistence,
  identity: { initialize: initializeGatewayIdentity, changed: identitySigningChanged },
  deletionParticipant: { id: "ai", cleanup: cleanupAiWorkspaceResources },
  start: startAiServer,
  stop: stopAiServer,
}

export const authenticateGatewayIdentity: GatewayAuthentication = async request => {
  const verified = await authenticateProxyKey(request)
  return verified ? { workspace: verified.workspace, credentialId: verified.apiKey.id } : undefined
}
