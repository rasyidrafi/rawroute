import { createInterface } from "node:readline"
import { randomUUID } from "node:crypto"
import { closeLocalDatabase, getDatabase, withTransaction } from "@rawroute/platform/server/database"
import { configurePlatformServer } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { aiLocalDatabase, initializeAiPersistence } from "../src/server/local-db"
import { BudgetDeniedError, checkBudget, getBudgetRows, recordUsageEvent, getDashboardPayload, upsertBudget } from "../src/server/analytics"
import { createApiKey, findApiKeyByValue, listModels, upsertModel, upsertProvider } from "../src/server/store"
import { saveModelPricingVersion } from "../src/server/model-pricing"
import { createInvite, joinServer, unlinkServer } from "../src/server/sync/pairing"
import { servePeer } from "../src/server/sync/peer"
import { exchange } from "../src/server/sync/runner"
import { activeLink, type Link } from "../src/server/sync/types"
import type { UsageEvent } from "../src/contracts/domain"

type RpcMessage =
  | { kind: "command"; id: string; operation: string; input?: Record<string, unknown> }
  | { kind: "transport-result"; id: string; error?: string; response?: { status: number; headers: Record<string, string>; body: string } }

const workspace = { id: process.env.SYNC_TEST_WORKSPACE!, storageMode: "scoped" as const }
const pendingTransport = new Map<string, { resolve: (response: Response) => void; reject: (error: Error) => void }>()
const output = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)

configurePlatformServer({ identity: { initialize: () => {}, changed: () => {} }, participants: [] })
initializeAiPersistence()

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = input instanceof Request ? new Request(input, init) : new Request(input, init)
  const id = randomUUID()
  const pending = new Promise<Response>((resolve, reject) => pendingTransport.set(id, { resolve, reject }))
  output({
    kind: "transport",
    id,
    request: {
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers.entries()),
      body: await request.clone().text(),
    },
  })
  return pending
}) as typeof fetch

const close = async () => {
  await closeLocalDatabase()
  process.exit(0)
}

async function dashboard() {
  return runInWorkspace(workspace, async () => {
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
    const payload = await getDashboardPayload({ preset: "custom", from: day(-1), to: day(2), granularity: "daily" })
    return { summary: payload.summary, keys: payload.keys }
  })
}

async function activeLinkForWorker(): Promise<Link> {
  const link = activeLink(getDatabase())
  if (!link) throw new Error("Worker has no active sync link")
  return link
}

async function addUsage(input: { id: string; costMicros: number; completedAt?: string; gatewayKeyId?: string; status?: number }) {
  return runInWorkspace(workspace, async () => {
    const event: UsageEvent = {
      id: input.id,
      gatewayKeyId: input.gatewayKeyId || (globalThis as typeof globalThis & { syncTestKeyId?: string }).syncTestKeyId!,
      gatewayModelId: "test/sync-model",
      protocol: "openai-chat",
      startedAt: input.completedAt || new Date().toISOString(),
      completedAt: input.completedAt || new Date().toISOString(),
      status: input.status ?? 200,
      durationMs: 12,
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 2,
      costMicros: input.costMicros,
      pricingConfidence: "exact",
      usageAvailable: true,
    }
    await recordUsageEvent(event, null)
    return event
  })
}

async function reviseUsage(id: string, costMicros: number) {
  return runInWorkspace(workspace, async () => {
    const collection = `${(await import("../src/server/usage-projection")).usagePrefix()}_workspaces/${workspace.id}/usageEvents`
    const reference = aiLocalDatabase().collection(collection).doc(id)
    const snapshot = await reference.get()
    if (!snapshot.exists) throw new Error("Usage event is missing")
    const event = snapshot.data() as UsageEvent
    await reference.delete()
    await recordUsageEvent({ ...event, costMicros }, null)
    return { id, costMicros }
  })
}

async function runExchange() {
  const link = await activeLinkForWorker()
  const startedAt = new Date().toISOString()
  const run = {
    protocolVersion: 1 as const,
    linkId: link.linkId,
    runId: randomUUID(),
    cutoff: new Date(Date.now() + 60_000).toISOString(),
  }
  await withTransaction(async () => {
    getDatabase().query(`INSERT INTO sync_runs (
      runId, linkId, generation, cutoff, startedAt, leaseUntil, finishedAt,
      pushStatus, pullStatus, pushCount, pullCount, error, nextAttempt, attempt
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', 'pending', 0, 0, NULL, NULL, 0)`)
      .run(run.runId, link.linkId, link.generation, run.cutoff, startedAt, new Date(Date.now() + 120_000).toISOString())
  })
  let direction: "push" | "pull" = "push"
  try {
    await exchange(link, run, async (completedDirection, count) => {
      direction = completedDirection === "push" ? "pull" : completedDirection
      await withTransaction(async () => {
        const statusField = completedDirection === "push" ? "pushStatus" : "pullStatus"
        const countField = completedDirection === "push" ? "pushCount" : "pullCount"
        getDatabase().query(`UPDATE sync_runs SET ${statusField}='success', ${countField}=? WHERE runId=?`).run(count, run.runId)
      })
    }, new AbortController().signal)
    await withTransaction(async () => {
      getDatabase().query("UPDATE sync_runs SET pushStatus='success', pullStatus='success', finishedAt=?, leaseUntil=NULL WHERE runId=?")
        .run(new Date().toISOString(), run.runId)
    })
  } catch (error) {
    await withTransaction(async () => {
      const statusField = direction === "push" ? "pushStatus" : "pullStatus"
      getDatabase().query(`UPDATE sync_runs SET ${statusField}='failed', error=? WHERE runId=?`).run(error instanceof Error ? error.message : "SYNC_FAILED", run.runId)
    })
    throw error
  }
  return { runId: run.runId }
}

async function serve(input: Record<string, unknown>) {
  const serialized = input.request as { url: string; method: string; headers: Record<string, string>; body: string }
  const request = new Request(serialized.url, { method: serialized.method, headers: serialized.headers, body: serialized.method === "GET" || serialized.method === "HEAD" ? undefined : serialized.body })
  const action = new URL(serialized.url).pathname.split("/").at(-1) || ""
  const response = await servePeer(request, action)
  return { status: response.status, headers: Object.fromEntries(response.headers.entries()), body: await response.text() }
}

async function handle(operation: string, input: Record<string, unknown> = {}) {
  switch (operation) {
    case "initialize": {
      return runInWorkspace(workspace, async () => {
        const provider = await upsertProvider({ name: "Test", prefix: "test", baseUrl: "https://example.test/v1", protocol: "openai-chat", authType: "none", headers: {}, enabled: true })
        const model = await upsertModel(provider.id, { gatewayModelId: "test/sync-model", name: "Test", upstreamModel: "test", enabled: true })
        await saveModelPricingVersion({ modelId: model.id, rates: { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, cacheReadMicrosPerMillion: 0, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] })
        const key = await findApiKeyByValue("sk-rr-sync-integration-shared-key") || await createApiKey("shared sync key", "sk-rr-sync-integration-shared-key")
        ;(globalThis as typeof globalThis & { syncTestKeyId?: string }).syncTestKeyId = key.id
        await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: Number(input.weeklyLimitMicros || 30_000_000), enabled: true })
        return { workspaceId: workspace.id, keyId: key.id }
      })
    }
    case "invite":
      return runInWorkspace(workspace, () => createInvite(workspace.id))
    case "unlink":
      return runInWorkspace(workspace, () => unlinkServer(workspace.id))
    case "budget":
      return runInWorkspace(workspace, async () => {
        const key = await findApiKeyByValue("sk-rr-sync-integration-shared-key")
        if (!key) throw new Error("Missing shared key")
        let allowed = true
        const model = (await listModels()).find(item => item.gatewayModelId === "test/sync-model")!
        try { await checkBudget(key.id, model.gatewayModelId, model.id) } catch (error) {
          if (!(error instanceof BudgetDeniedError)) throw error
          allowed = false
        }
        const row = (await getBudgetRows()).find(item => item.apiKeyId === key.id)!
        return { allowed, spent: row.spentMicros, remaining: row.weeklyLimitMicros - row.spentMicros! }
      })
    case "join":
      await runInWorkspace(workspace, () => joinServer(workspace.id, String(input.url)))
      return { ok: true }
    case "serve":
      return serve(input)
    case "record":
      return addUsage({ id: String(input.id), costMicros: Number(input.costMicros), completedAt: String(input.completedAt) })
    case "recordMany": {
      const keyId = (globalThis as typeof globalThis & { syncTestKeyId?: string }).syncTestKeyId!
      const startedAt = performance.now()
      let maxWritePauseMs = 0
      for (let index = 0; index < Number(input.count); index += 1) {
        const writeStartedAt = performance.now()
        await addUsage({ id: `synthetic-${String(index).padStart(4, "0")}`, costMicros: 0, completedAt: String(input.completedAt), gatewayKeyId: keyId })
        maxWritePauseMs = Math.max(maxWritePauseMs, performance.now() - writeStartedAt)
      }
      return { count: Number(input.count), writeMs: performance.now() - startedAt, maxWritePauseMs }
    }
    case "revise":
      return reviseUsage(String(input.id), Number(input.costMicros))
    case "exchange":
      return runExchange()
    case "dashboard":
      return dashboard()
    case "link":
      return activeLinkForWorker()
    case "dbMetrics": {
      const database = getDatabase()
      const tables = database.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
      const tableCounts = Object.fromEntries(tables.filter(row => row.name.startsWith("sync_")).map(row => [row.name, database.query(`SELECT COUNT(*) AS count FROM ${row.name}`).get()]))
      return { tableCounts }
    }
    case "close":
      setTimeout(() => void close(), 0)
      return { closing: true }
    default:
      throw new Error(`Unknown worker operation: ${operation}`)
  }
}

function receive(message: RpcMessage) {
  if (message.kind === "transport-result") {
    const pending = pendingTransport.get(message.id)
    if (!pending) return
    pendingTransport.delete(message.id)
    if (message.error) pending.reject(new Error(message.error))
    else {
      const response = message.response!
      pending.resolve(new Response(response.body, { status: response.status, headers: response.headers }))
    }
    return
  }
  void handle(message.operation, message.input).then(
    value => output({ kind: "result", id: message.id, ok: true, value }),
    error => output({ kind: "result", id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
  )
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on("line", line => {
  try { receive(JSON.parse(line) as RpcMessage) }
  catch (error) { output({ kind: "fatal", error: error instanceof Error ? error.message : String(error) }) }
})
