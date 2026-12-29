import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { randomUUID } from "node:crypto"

type SerializedRequest = { url: string; method: string; headers: Record<string, string>; body: string }
type SerializedResponse = { status: number; headers: Record<string, string>; body: string }
type WorkerMessage =
  | { kind: "result"; id: string; ok: boolean; value?: unknown; error?: string }
  | { kind: "transport"; id: string; request: SerializedRequest }
  | { kind: "fatal"; error: string }

type Pending = { resolve(value: unknown): void; reject(error: Error): void }
type InstanceOptions = { name: string; databasePath: string; origin: string }

const rawrouteRoot = join(import.meta.dir, "../..")
let temporaryDirectory: string | undefined

class SyncInstance {
  readonly name: string
  readonly origin: string
  readonly databasePath: string
  readonly process: Bun.Subprocess<"pipe", "pipe", "pipe">
  private readonly pending = new Map<string, Pending>()
  private outputBuffer = ""
  onTransport?: (id: string, request: SerializedRequest) => Promise<SerializedResponse | undefined>
  private closed = false

  constructor(options: InstanceOptions) {
    this.name = options.name
    this.origin = options.origin
    this.databasePath = options.databasePath
    this.process = Bun.spawn([process.execPath, "run", join(import.meta.dir, "sync-instance-worker.ts")], {
      cwd: rawrouteRoot,
      env: {
        ...process.env,
        NODE_ENV: "test",
        STORAGE_BACKEND: "sqlite",
        SQLITE_PATH: options.databasePath,
        SYNC_TEST_WORKSPACE: options.name === "A" ? "origin-workspace" : "outbound-workspace",
        RAWROUTE_PUBLIC_ORIGIN: options.origin,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    void this.readStdout()
    void this.readStderr()
  }

  private async readStdout() {
    const reader = this.process.stdout.getReader()
    const decoder = new TextDecoder()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        this.outputBuffer += decoder.decode(value, { stream: true })
        let newline = this.outputBuffer.indexOf("\n")
        while (newline >= 0) {
          const line = this.outputBuffer.slice(0, newline)
          this.outputBuffer = this.outputBuffer.slice(newline + 1)
          if (line) this.receive(JSON.parse(line) as WorkerMessage)
          newline = this.outputBuffer.indexOf("\n")
        }
      }
    } catch (error) {
      this.failPending(error instanceof Error ? error : new Error(String(error)))
    } finally {
      this.failPending(new Error(`${this.name} worker exited`))
    }
  }

  private async readStderr() {
    const reader = this.process.stderr.getReader()
    const decoder = new TextDecoder()
    let text = ""
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
      }
    } catch { /* Child exit can close the stream while stdout still reports a result. */ }
    if (text.trim()) this.failPending(new Error(`${this.name} worker stderr: ${text.trim()}`))
  }

  private receive(message: WorkerMessage) {
    if (message.kind === "transport") {
      void this.onTransport?.(message.id, message.request).then(
        response => this.transportResult(message.id, undefined, response),
        error => this.transportResult(message.id, error instanceof Error ? error.message : String(error)),
      )
      return
    }
    if (message.kind === "fatal") {
      this.failPending(new Error(`${this.name} worker error: ${message.error}`))
      return
    }
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    if (message.ok) pending.resolve(message.value)
    else pending.reject(new Error(message.error || `${this.name} operation failed`))
  }

  private failPending(error: Error) {
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
  }

  private async write(message: unknown) {
    this.process.stdin.write(`${JSON.stringify(message)}\n`)
    await this.process.stdin.flush()
  }

  async request<T = unknown>(operation: string, input?: Record<string, unknown>): Promise<T> {
    if (this.closed) throw new Error(`${this.name} worker is closed`)
    const id = randomUUID()
    const result = new Promise<T>((resolve, reject) => this.pending.set(id, { resolve: value => resolve(value as T), reject }))
    await this.write({ kind: "command", id, operation, input })
    return result.catch(error => { throw new Error(`${this.name} ${operation}: ${error instanceof Error ? error.message : String(error)}`) })
  }

  async transportResult(id: string, error?: string, response?: SerializedResponse) {
    if (this.closed) return
    await this.write({ kind: "transport-result", id, error, response })
  }

  async close() {
    if (this.closed) return
    this.closed = true
    try {
      const id = randomUUID()
      this.process.stdin.write(`${JSON.stringify({ kind: "command", id, operation: "close" })}\n`)
      await this.process.stdin.flush()
      this.process.stdin.end()
      await this.process.exited
    } finally {
      this.failPending(new Error(`${this.name} worker closed`))
    }
  }
}

class MockPeerTransport {
  readonly requests: Array<{ from: string; to: string; action: string; elapsedMs: number; signed: boolean }> = []
  readonly instances = new Map<string, SyncInstance>()
  latencyMs = 2
  private fail: { from: string; action: string } | undefined

  add(instance: SyncInstance) {
    this.instances.set(instance.origin, instance)
    instance.onTransport = (id, request) => this.forward(instance, id, request)
  }

  failNext(from: string, action: string) {
    this.fail = { from, action }
  }

  count(from: string, action: string) {
    return this.requests.filter(request => request.from === from && request.action === action).length
  }

  private async forward(source: SyncInstance, id: string, request: SerializedRequest): Promise<SerializedResponse | undefined> {
    const target = this.instances.get(new URL(request.url).origin)
    const action = new URL(request.url).pathname.split("/").at(-1) || ""
    const startedAt = performance.now()
    const signed = Object.keys(request.headers).some(header => header.toLowerCase().includes("signature"))
    if (this.fail?.from === source.name && this.fail.action === action) {
      this.fail = undefined
      this.requests.push({ from: source.name, to: target?.name || "unrouted", action, elapsedMs: performance.now() - startedAt, signed })
      throw new Error("SYNC_TEST_TRANSPORT_INTERRUPTED")
    }
    if (!target) throw new Error(`No isolated peer is registered for ${new URL(request.url).origin}`)
    await Bun.sleep(this.latencyMs)
    const servedAt = performance.now()
    const response = await target.request<SerializedResponse>("serve", { request })
    this.requests.push({ from: source.name, to: target.name, action, elapsedMs: performance.now() - startedAt + (performance.now() - servedAt), signed })
    return response
  }
}

async function sqliteBytes(databasePath: string) {
  let bytes = 0
  for (const suffix of ["", "-wal", "-shm"]) {
    try { bytes += (await stat(`${databasePath}${suffix}`)).size }
    catch { /* SQLite removes sidecars when a worker closes. */ }
  }
  return bytes
}

let instances: SyncInstance[] = []
afterEach(async () => {
  await Promise.all(instances.map(instance => instance.close()))
  instances = []
  if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true })
  temporaryDirectory = undefined
})

test("two isolated SQLite instances pair, exchange signed snapshots, recover a partial run and replace corrected usage", async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), "rawroute-sync-integration-"))
  const network = new MockPeerTransport()
  const a = new SyncInstance({ name: "A", databasePath: join(temporaryDirectory, "a.sqlite"), origin: "https://8.8.8.8" })
  const b = new SyncInstance({ name: "B", databasePath: join(temporaryDirectory, "b.sqlite"), origin: "https://1.1.1.1" })
  instances = [a, b]
  network.add(a)
  network.add(b)

  const [aSetup, bSetup] = await Promise.all([
    a.request<{ workspaceId: string; keyId: string }>("initialize", { weeklyLimitMicros: 15_000_000 }),
    b.request<{ workspaceId: string; keyId: string }>("initialize", { weeklyLimitMicros: 30_000_000 }),
  ])
  expect(aSetup.workspaceId).not.toBe(bSetup.workspaceId)
  expect(aSetup.keyId).not.toBe(bSetup.keyId)

  const invitation = await a.request<{ url: string }>("invite")
  await b.request("join", { url: invitation.url })
  const linkA = await a.request<{ linkId: string; syncFrom: string }>("link")
  const linkB = await b.request<{ linkId: string; syncFrom: string }>("link")
  expect(linkA.linkId).toBe(linkB.linkId)
  expect(linkA.syncFrom).toBe(linkB.syncFrom)

  const completedAt = new Date(Math.max(Date.now(), Date.parse(linkA.syncFrom))).toISOString()
  await a.request("record", { id: "usage-a", costMicros: 10_000_000, completedAt })
  await b.request("record", { id: "usage-b", costMicros: 7_000_000, completedAt })
  const write = await b.request<{ count: number; writeMs: number; maxWritePauseMs: number }>("recordMany", { count: 600, completedAt })
  expect(write.count).toBe(600)
  expect(await a.request("budget")).toMatchObject({ allowed: true, spent: 10_000_000 })

  const bytesBefore = (await Promise.all([sqliteBytes(a.databasePath), sqliteBytes(b.databasePath)])).reduce((sum, bytes) => sum + bytes, 0)
  const rehearsalStartedAt = performance.now()
  network.failNext("B", "pull")
  const failed = await b.request("exchange").then(() => false, () => true)
  expect(failed).toBe(true)
  expect(network.count("B", "pull")).toBe(1)
  const aAfterPartial = await a.request<{ tableCounts: Record<string, { count: number }> }>("dbMetrics")
  const bAfterPartial = await b.request<{ tableCounts: Record<string, { count: number }> }>("dbMetrics")
  expect(aAfterPartial.tableCounts.sync_peer_events?.count).toBe(601)
  expect(bAfterPartial.tableCounts.sync_peer_events?.count || 0).toBe(0)

  await b.close()
  instances = [a]
  const restartedB = new SyncInstance({ name: "B-restarted", databasePath: join(temporaryDirectory, "b.sqlite"), origin: "https://1.1.1.1" })
  instances.push(restartedB)
  network.add(restartedB)

  const requestLatencyMs: number[] = []
  let exchangeFinished = false
  let recoveryExchangeMs = 0
  const recoveryStartedAt = performance.now()
  const exchangePromise = restartedB.request("exchange").finally(() => {
    recoveryExchangeMs = performance.now() - recoveryStartedAt
    exchangeFinished = true
  })
  while (!exchangeFinished && requestLatencyMs.length < 50) {
    const startedAt = performance.now()
    await a.request("dashboard")
    requestLatencyMs.push(performance.now() - startedAt)
  }
  await exchangePromise
  const syncMs = performance.now() - rehearsalStartedAt
  const [aDashboard, bDashboard] = await Promise.all([a.request<{ summary: { costMicros: number } }>("dashboard"), restartedB.request<{ summary: { costMicros: number } }>("dashboard")])
  expect(aDashboard.summary.costMicros).toBe(17_000_000)
  expect(bDashboard.summary.costMicros).toBe(17_000_000)
  expect(await a.request("budget")).toMatchObject({ allowed: false, spent: 17_000_000 })
  expect(await restartedB.request("budget")).toMatchObject({ allowed: true, spent: 17_000_000, remaining: 13_000_000 })

  const pushesAfterFirstSuccess = network.count("B-restarted", "push")
  const pullsAfterFirstSuccess = network.count("B-restarted", "pull")
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await restartedB.request("exchange")
    expect((await a.request<{ summary: { costMicros: number } }>("dashboard")).summary.costMicros).toBe(17_000_000)
    expect((await restartedB.request<{ summary: { costMicros: number } }>("dashboard")).summary.costMicros).toBe(17_000_000)
  }
  expect(network.count("B-restarted", "push")).toBe(pushesAfterFirstSuccess)
  expect(network.count("B-restarted", "pull")).toBe(pullsAfterFirstSuccess)

  await restartedB.request("revise", { id: "usage-b", costMicros: 6_000_000 })
  await restartedB.request("exchange")
  const [aCorrected, bCorrected] = await Promise.all([a.request<{ summary: { costMicros: number } }>("dashboard"), restartedB.request<{ summary: { costMicros: number } }>("dashboard")])
  expect(aCorrected.summary.costMicros).toBe(16_000_000)
  expect(bCorrected.summary.costMicros).toBe(16_000_000)
  const correctedPushes = network.count("B-restarted", "push")
  await restartedB.request("exchange")
  expect(network.count("B-restarted", "push")).toBe(correctedPushes)
  await restartedB.request("unlink")
  expect(await a.request("budget")).toMatchObject({ allowed: false, spent: 16_000_000 })
  expect(await restartedB.request("budget")).toMatchObject({ allowed: true, spent: 16_000_000 })
  const relink = await a.request<{ url: string }>("invite")
  await restartedB.request("join", { url: relink.url })
  await restartedB.request("exchange")
  expect(await a.request("budget")).toMatchObject({ allowed: false, spent: 16_000_000 })
  expect(await restartedB.request("budget")).toMatchObject({ allowed: true, spent: 16_000_000 })

  const bytesAfter = (await Promise.all([sqliteBytes(a.databasePath), sqliteBytes(restartedB.databasePath)])).reduce((sum, bytes) => sum + bytes, 0)
  const sortedLatency = requestLatencyMs.toSorted((left, right) => left - right)
  const metric = {
    syntheticEvents: write.count,
    measuredWriteMs: write.writeMs,
    measuredMaxWritePauseMs: write.maxWritePauseMs,
    syncMs,
    recoveryExchangeMs,
    sqliteBytesBeforeSync: bytesBefore,
    sqliteBytesAfterSync: bytesAfter,
    dashboardRequestLatencyMs: {
      samples: sortedLatency.length,
      p50: sortedLatency[Math.floor(sortedLatency.length * 0.5)] ?? 0,
      p95: sortedLatency[Math.min(sortedLatency.length - 1, Math.floor(sortedLatency.length * 0.95))] ?? 0,
      max: sortedLatency.at(-1) ?? 0,
    },
    pageRequests: network.requests.filter(request => request.action === "push" || request.action === "pull").length,
  }
  console.info(`SYNC_INTEGRATION_REHEARSAL ${JSON.stringify(metric)}`)

  expect(network.requests.length).toBeGreaterThan(0)
  expect(network.requests.every(request => request.signed)).toBe(true)
  expect(network.count("B", "push")).toBeGreaterThan(1)
  expect(network.count("B-restarted", "pull")).toBeGreaterThan(0)
  expect(linkA.syncFrom).toMatch(/^\d{4}-\d{2}-\d{2}T.*\.\d{3}Z$/)
})
