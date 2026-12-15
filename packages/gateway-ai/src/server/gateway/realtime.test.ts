import { afterEach, beforeEach, expect, test } from "bun:test"
import { DEFAULT_WORKSPACE_ID } from "@rawroute/platform/contracts/workspace"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { configurePlatformServer, createWorkspace, resetWorkspacesForTests } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { closeWorkspaceAdmission, drainWorkspaceActivity, reopenWorkspaceAdmission } from "@rawroute/platform/server/workspace-activity"
import { _resetMemoryBackend, createApiKey, upsertProvider } from "../store"
import { registerCodexCredential } from "../codex-credentials"
import { resetAnalyticsForTests, upsertBudget } from "../analytics"
import { claimRealtimeCall, createRealtimeCall, listRealtimeCalls, setRealtimeCreateCallForTests, stopRealtimeCall } from "./realtime"
import { cleanupAiWorkspaceResources } from "../workspace-cleanup"
import { drainGatewayExecutions, resumeGatewayExecutions } from "./admission"

const workspace = { id: DEFAULT_WORKSPACE_ID, storageMode: "scoped" as const }
const selected: string[] = []
let terminationResult = true
let terminateCount = 0
let keyId = ""

beforeEach(async () => {
  await closeLocalDatabase()
  Object.assign(process.env, { NODE_ENV: "test", STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  _resetMemoryBackend(); resetAnalyticsForTests(); resumeGatewayExecutions()
  configurePlatformServer({ identity: { initialize: () => {}, changed: () => {} }, participants: [] })
  await resetWorkspacesForTests()
  selected.length = 0; terminationResult = true; terminateCount = 0
  await runInWorkspace(workspace, async () => {
    const key = await createApiKey("voice key", "voice-token")
    keyId = key.id
    await createApiKey("other key", "other-token")
    const provider = await upsertProvider({ name: "Codex", prefix: "codex", baseUrl: "https://example.invalid", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true })
    for (const accountId of ["account-a", "account-b"]) await registerCodexCredential(provider.id, { accountId, name: accountId, secrets: { accessToken: "test" } })
  })
  setRealtimeCreateCallForTests(async account => {
    selected.push(account.accountId!)
    return { sdp: "answer", connect: async () => { throw new Error("not connected") }, terminate: async () => { terminateCount++; return terminationResult } }
  })
})

afterEach(async () => {
  terminationResult = true
  reopenWorkspaceAdmission(workspace.id)
  for (const call of listRealtimeCalls(workspace.id)) stopRealtimeCall(workspace.id, call.id)
  await tick()
  await drainGatewayExecutions(1000)
  resumeGatewayExecutions(); setRealtimeCreateCallForTests()
  await closeLocalDatabase(); await resetWorkspacesForTests(); _resetMemoryBackend()
})

function request(token = "voice-token") {
  const form = new FormData()
  form.set("sdp", "offer")
  form.set("session", JSON.stringify({ type: "realtime", model: "gpt-live-1.1-codex", output_modalities: ["audio"] }))
  return new Request("http://local/v1/realtime/calls", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form })
}
function claim(id: string, token = "voice-token") { return claimRealtimeCall(new Request(`http://local/v1/realtime?call_id=${id}`, { headers: { authorization: `Bearer ${token}` } })) }
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

test("authenticates, balances distinct accounts, isolates and claims once", async () => {
  expect((await createRealtimeCall(request("bad"))).status).toBe(401)
  const first = await createRealtimeCall(request())
  const second = await createRealtimeCall(request())
  expect([first.status, second.status]).toEqual([201, 201])
  expect(new Set(selected).size).toBe(2)
  expect((await createRealtimeCall(request())).status).toBe(409)
  const id = first.headers.get("location")!.split("/").pop()!
  expect((await claim(id, "other-token") as Response).status).toBe(404)
  expect(stopRealtimeCall("another-workspace", id)).toBe(false)
  const claimed = await claim(id)
  expect(claimed instanceof Response).toBe(false)
  expect((await claim(id) as Response).status).toBe(404)
  if (!(claimed instanceof Response)) claimed.close()
  await tick()
  expect((await createRealtimeCall(request())).status).toBe(201)
  expect(selected[2]).toBe(selected[0])
})

test("retains busy account on failed hangup and releases after admin retry", async () => {
  const response = await createRealtimeCall(request())
  const id = response.headers.get("location")!.split("/").pop()!
  terminationResult = false
  expect(stopRealtimeCall(workspace.id, id)).toBe(true)
  await tick()
  expect(listRealtimeCalls(workspace.id).find(call => call.id === id)?.status).toBe("stop_failed")
  expect((await createRealtimeCall(request())).status).toBe(201)
  expect((await createRealtimeCall(request())).status).toBe(409)
  terminationResult = true
  expect(stopRealtimeCall(workspace.id, id)).toBe(true)
  await tick()
  expect(listRealtimeCalls(workspace.id).some(call => call.id === id)).toBe(false)
  expect(terminateCount).toBe(2)
  expect((await createRealtimeCall(request())).status).toBe(201)
})

test("budget policy denies unmetered live calls", async () => {
  await runInWorkspace(workspace, () => upsertBudget({ apiKeyId: keyId, weeklyLimitMicros: 1000000, enabled: true }))
  expect((await createRealtimeCall(request())).status).toBeGreaterThanOrEqual(400)
  expect(selected).toEqual([])
})

test("bootstrap failure keeps account reserved until hangup retry", async () => {
  const { CodexLiveError } = await import("../codex/realtime")
  setRealtimeCreateCallForTests(async account => {
    selected.push(account.accountId!)
    throw new CodexLiveError("failed after creation", 502, async () => { terminateCount++; return terminationResult })
  })
  terminationResult = false
  expect((await createRealtimeCall(request())).status).toBe(503)
  await tick()
  const call = listRealtimeCalls(workspace.id)[0]!
  expect(call.status).toBe("stop_failed")
  terminationResult = true
  expect(stopRealtimeCall(workspace.id, call.id)).toBe(true)
  await tick()
  expect(listRealtimeCalls(workspace.id)).toEqual([])
  expect(terminateCount).toBe(2)
})

test("failed teardown releases activity so workspace deletion and shutdown can drain", async () => {
  await createRealtimeCall(request())
  terminationResult = false
  const id = listRealtimeCalls(workspace.id)[0]!.id
  stopRealtimeCall(workspace.id, id)
  await tick()
  expect(listRealtimeCalls(workspace.id)[0]?.status).toBe("stop_failed")
  closeWorkspaceAdmission(workspace.id)
  await drainWorkspaceActivity(workspace.id)
  await drainGatewayExecutions(1000)
  expect(listRealtimeCalls(workspace.id)[0]?.status).toBe("stop_failed")
  resumeGatewayExecutions()
  reopenWorkspaceAdmission(workspace.id)
})

test("stop during bootstrap holds the account until upstream hangup completes", async () => {
  let resolveCreate!: (value: { sdp: string; connect: () => Promise<WebSocket>; terminate: () => Promise<boolean> }) => void
  let resolveHangup!: (value: boolean) => void
  setRealtimeCreateCallForTests(async account => {
    selected.push(account.accountId!)
    return await new Promise(resolve => { resolveCreate = resolve })
  })
  const creating = createRealtimeCall(request())
  while (!resolveCreate) await tick()
  const pending = listRealtimeCalls(workspace.id)[0]!
  expect(pending.status).toBe("connecting")
  stopRealtimeCall(workspace.id, pending.id)
  expect(listRealtimeCalls(workspace.id)[0]?.status).toBe("stopping")
  resolveCreate({ sdp: "answer", connect: async () => { throw new Error("unused") }, terminate: () => new Promise(resolve => { resolveHangup = resolve }) })
  expect((await creating).status).toBe(503)
  expect(listRealtimeCalls(workspace.id)[0]?.status).toBe("stopping")
  expect((await claim(pending.id) as Response).status).toBe(404)
  resolveHangup(true)
  await tick()
  expect(listRealtimeCalls(workspace.id)).toEqual([])
})


test("drain waits for pending bootstrap and bounded hangup", async () => {
  let resolveCreate!: (value: { sdp: string; connect: () => Promise<WebSocket>; terminate: () => Promise<boolean> }) => void
  let resolveHangup!: (value: boolean) => void
  setRealtimeCreateCallForTests(async () => await new Promise(resolve => { resolveCreate = resolve }))
  const creating = createRealtimeCall(request())
  while (!resolveCreate) await tick()
  let drained = false
  const draining = drainGatewayExecutions(1000).then(() => { drained = true })
  await tick()
  expect(drained).toBe(false)
  resolveCreate({ sdp: "answer", connect: async () => { throw new Error("unused") }, terminate: () => new Promise(resolve => { resolveHangup = resolve }) })
  expect((await creating).status).toBe(503)
  expect(drained).toBe(false)
  resolveHangup(true)
  await draining
  expect(drained).toBe(true)
  expect(listRealtimeCalls(workspace.id)).toEqual([])
  resumeGatewayExecutions()
})

test("active calls do not keep workspace deletion waiting", async () => {
  expect((await createRealtimeCall(request())).status).toBe(201)
  closeWorkspaceAdmission(workspace.id)
  await drainWorkspaceActivity(workspace.id)
  expect(listRealtimeCalls(workspace.id)).toHaveLength(1)
  reopenWorkspaceAdmission(workspace.id)
})


test("workspace cleanup retries failed call teardown before removing credentials", async () => {
  const target = await createWorkspace("Live cleanup")
  await runInWorkspace(target, async () => {
    await createApiKey("workspace key", "cleanup-token")
    const provider = await upsertProvider({ name: "Codex", prefix: "codex", baseUrl: "https://example.invalid", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true })
    await registerCodexCredential(provider.id, { accountId: "cleanup-account", secrets: { accessToken: "test" } })
  })
  expect((await createRealtimeCall(request("cleanup-token"))).status).toBe(201)
  closeWorkspaceAdmission(target.id)
  await drainWorkspaceActivity(target.id)
  terminationResult = false
  await expect(cleanupAiWorkspaceResources(target.id)).rejects.toThrow("Unable to terminate")
  expect(listRealtimeCalls(target.id)[0]?.status).toBe("stop_failed")
  terminationResult = true
  await cleanupAiWorkspaceResources(target.id)
  expect(listRealtimeCalls(target.id)).toEqual([])
  reopenWorkspaceAdmission(target.id)
})
