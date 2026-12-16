import { liveDelegationTool, liveInputTranscriptionModel, liveModel, standardRealtimeModels } from "../../contracts/catalog"
import { realtimeHttp } from "./realtime-http"
import { realtimeRelay } from "../realtime-relay"
import { setAdditionalTransportsForTests } from "./realtime"
import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { DEFAULT_WORKSPACE_ID } from "@rawroute/platform/contracts/workspace"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { configurePlatformServer, createWorkspace, resetWorkspacesForTests } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { closeWorkspaceAdmission, drainWorkspaceActivity, reopenWorkspaceAdmission } from "@rawroute/platform/server/workspace-activity"
import { _resetMemoryBackend, createApiKey, rotateApiKey, upsertProvider } from "../store"
import { registerCodexCredential } from "../codex-credentials"
import { getBudgetRows, recordUsageEvent, resetAnalyticsForTests, setBudgetBypassEnabled, setBudgetUnlimitedSettings, upsertBudget } from "../analytics"
import { claimRealtimeCall, createRealtimeCall, listRealtimeCalls, setRealtimeCreateCallForTests, stopRealtimeCall } from "./realtime"
import { cleanupAiWorkspaceResources } from "../workspace-cleanup"
import { drainGatewayExecutions, resumeGatewayExecutions } from "./admission"
import { logs } from "@rawroute/observability/server/store"
import { StandardRealtimeSidebandError } from "../codex/realtime"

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
  resumeGatewayExecutions(); setRealtimeCreateCallForTests(); setAdditionalTransportsForTests()
  await closeLocalDatabase(); await resetWorkspacesForTests(); _resetMemoryBackend()
})

const liveSession = {
  type: "realtime", model: liveModel, audio: { input: { transcription: { model: liveInputTranscriptionModel } } },
  tool_choice: "auto", tools: [liveDelegationTool],
}

function request(token = "voice-token") {
  const form = new FormData()
  form.set("sdp", "offer")
  form.set("session", JSON.stringify({ ...liveSession, output_modalities: ["audio"] }))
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

test("budgeted keys in another workspace can use every unpriced voice transport", async () => {
  const otherWorkspace = await createWorkspace("Voice workspace")
  const token = "other-workspace-voice-token"
  await runInWorkspace(otherWorkspace, async () => {
    const key = await createApiKey("Budgeted voice key", token)
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1000000, enabled: true })
    const now = new Date().toISOString()
    await recordUsageEvent({
      id: "text-spend", gatewayKeyId: key.id, gatewayModelId: "text/model", protocol: "openai-responses",
      startedAt: now, completedAt: now, status: 200, durationMs: 1, inputTokens: 1, outputTokens: 0,
      cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 1, costMicros: 1000000, pricingConfidence: "exact", usageAvailable: true,
    })
    expect((await getBudgetRows()).find(row => row.apiKeyId === key.id)?.spentMicros).toBe(1000000)
    const provider = await upsertProvider({ name: "Codex", prefix: "codex", baseUrl: "https://example.invalid", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true })
    await registerCodexCredential(provider.id, { accountId: "other-workspace-account", name: "voice account", secrets: { accessToken: "test" } })
  })
  setAdditionalTransportsForTests(async () => ({ sdp: "answer" }))
  const capabilities = await gateway("/v1/realtime/capabilities", token)
  expect(await capabilities.json()).toMatchObject({ requires_unlimited_key: false, data: expect.arrayContaining([
    expect.objectContaining({ id: "codex/gpt-realtime-2.1-mini", sideband: false, events: "websocket_or_data_channel" }),
  ]) })

  for (const model of [liveModel, ...standardRealtimeModels, "skydive"]) {
    const form = new FormData()
    form.set("sdp", "offer")
    form.set("session", JSON.stringify(model === liveModel ? liveSession : { type: "realtime", model: "codex/" + model }))
    const response = await gateway("/v1/realtime/calls", token, { method: "POST", body: form })
    expect(response.status).toBe(201)
    expect(await response.text()).toBe("answer")
    expect(stopRealtimeCall(otherWorkspace.id, response.headers.get("location")!.split("/").pop()!)).toBe(true)
    await tick()
  }
  expect(selected).toHaveLength(1 + standardRealtimeModels.length)
  expect(selected.every(account => account === "other-workspace-account")).toBe(true)

  const issued = await gateway("/v1/realtime/client_secrets", token, { method: "POST", body: JSON.stringify({ session: { type: "realtime", model: "gpt-realtime" } }) })
  expect(issued.status).toBe(200)
  const ephemeral = (await issued.json() as { value: string }).value
  const secretCall = await gateway("/v1/realtime/calls", ephemeral, { method: "POST", headers: { "content-type": "application/sdp" }, body: "offer" })
  expect(secretCall.status).toBe(201)
  expect(stopRealtimeCall(otherWorkspace.id, secretCall.headers.get("location")!.split("/").pop()!)).toBe(true)
  await tick()

  for (const query of [...standardRealtimeModels.map(model => "model=codex/" + model), "intent=transcription"]) {
    const call = await claimRealtimeCall(new Request("http://local/v1/realtime?" + query, { headers: { authorization: "Bearer " + token } }))
    if (call instanceof Response) throw new Error(`Expected a voice connection for ${query}; got ${call.status}`)
    call.close()
    await tick()
  }
  expect(listRealtimeCalls(otherWorkspace.id)).toEqual([])
})

test("explicit Unlimited Mode voice exclusions still apply", async () => {
  await runInWorkspace(workspace, async () => {
    await setBudgetUnlimitedSettings({ excludedModelIds: ["codex/" + liveModel, "codex/codex-speech"] })
    await setBudgetBypassEnabled(true)
  })
  expect((await createRealtimeCall(request())).status).toBe(403)
  const speech = await proxyGatewayRequest(new Request("http://local/v1/audio/speech", {
    method: "POST", headers: { authorization: "Bearer voice-token", "content-type": "application/json" },
    body: JSON.stringify({ model: "codex-speech", input: "Hello", language: "en" }),
  }))
  expect(speech.status).toBe(403)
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

test("retries definitive Live rejections sequentially with one secret", async () => {
  const { CodexLiveError } = await import("../codex/realtime")
  setRealtimeCreateCallForTests(async account => {
    selected.push(account.accountId!)
    if (selected.length === 1) throw new CodexLiveError("rejected", 404)
    return { sdp: "answer", connect: async () => { throw new Error("unused") }, terminate: async () => true }
  })
  const token = await secret(liveSession)
  const start = () => gateway("/v1/realtime/calls", token, { method: "POST", headers: { "content-type": "application/sdp" }, body: "offer" })
  expect((await start()).status).toBe(201)
  expect(new Set(selected).size).toBe(2)
  expect(listRealtimeCalls(workspace.id)[0]?.accountName).toBe(selected[1])
  expect((await start()).status).toBe(401)
})

test("retries Skydive rejections and stops after exhausting accounts", async () => {
  const { SkydiveError } = await import("../codex/skydive")
  setAdditionalTransportsForTests(async account => {
    selected.push(account.accountId!)
    throw new SkydiveError("rejected", selected.length === 1 ? 403 : 429)
  })
  const token = await secret({ type: "realtime", model: "skydive" })
  expect((await gateway("/v1/realtime/calls", token, { method: "POST", headers: { "content-type": "application/sdp" }, body: "offer" })).status).toBe(503)
  expect(new Set(selected).size).toBe(2)
  expect(listRealtimeCalls(workspace.id)).toEqual([])
})

test("does not retry ambiguous, post-creation, or cancelled failures", async () => {
  const { CodexLiveError } = await import("../codex/realtime")
  for (const error of [new Error("network"), new CodexLiveError("created", 403, async () => true)]) {
    selected.length = 0
    setRealtimeCreateCallForTests(async account => { selected.push(account.accountId!); throw error })
    expect((await createRealtimeCall(request())).status).toBe(503)
    await tick()
    expect(selected).toHaveLength(1)
  }
  selected.length = 0
  let rejectCreate!: (error: Error) => void
  setRealtimeCreateCallForTests(async account => { selected.push(account.accountId!); return await new Promise((_, reject) => { rejectCreate = reject }) })
  const creating = createRealtimeCall(request())
  while (!rejectCreate) await tick()
  stopRealtimeCall(workspace.id, listRealtimeCalls(workspace.id)[0]!.id)
  rejectCreate(new CodexLiveError("rejected", 429))
  expect((await creating).status).toBe(503)
  expect(selected).toHaveLength(1)
  expect(listRealtimeCalls(workspace.id)).toEqual([])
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

async function gateway(path: string, token = "voice-token", init: RequestInit = {}) {
  return realtimeHttp(new Request("http://local" + path, { ...init, headers: { authorization: "Bearer " + token, ...init.headers } }), path)
}

async function secret(session: Record<string, unknown>) {
  const issued = await gateway("/v1/realtime/client_secrets", "voice-token", { method: "POST", body: JSON.stringify({ session }) })
  expect(issued.status).toBe(200)
  return (await issued.json() as { value: string }).value
}

test("Live call and secret requests report invalid tools before reserving an account", async () => {
  for (const tools of [undefined, [{ ...liveDelegationTool, name: "other" }]]) {
    const session = { type: "realtime", model: "codex/" + liveModel, tools }
    const form = new FormData()
    form.set("sdp", "offer")
    form.set("session", JSON.stringify(session))
    const [call, issued] = await Promise.all([
      gateway("/v1/realtime/calls", "voice-token", { method: "POST", body: form }),
      gateway("/v1/realtime/client_secrets", "voice-token", { method: "POST", body: JSON.stringify({ session }) }),
    ])
    for (const response of [call, issued]) {
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: { type: "invalid_request_error", param: "tools", message: expect.stringContaining("delegate_task") },
      })
    }
  }
  expect(selected).toEqual([])
})

test("temporary WebRTC credentials bind the model, owner, session and one call, with CORS", async () => {
  const capabilities = await gateway("/v1/realtime/capabilities")
  expect((await capabilities.json() as { data: { id: string }[] }).data.map(x => x.id)).toEqual(["codex/gpt-live-1.1-codex", "codex/gpt-realtime", "codex/gpt-realtime-mini", "codex/gpt-realtime-1.5", "codex/gpt-realtime-2", "codex/gpt-realtime-2.1", "codex/gpt-realtime-2.1-mini", "codex/skydive", "codex/gpt-live-transcribe"])
  const preflight = await gateway("/v1/realtime/calls", "", { method: "OPTIONS" })
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get("access-control-allow-headers")).toContain("Authorization")
  const session = { ...liveSession, instructions: "hello" }
  expect((await gateway("/v1/realtime/client_secrets", "voice-token", {
    method: "POST", body: JSON.stringify({ session: { ...session, delegation: { type: "client" } } }),
  })).status).toBe(400)
  const token = await secret(session)
  const other = await secret(session)
  expect((await createRealtimeCall(request(token))).status).toBe(400)
  const start = () => gateway("/v1/realtime/calls", token, { method: "POST", headers: { "content-type": "application/sdp" }, body: "offer" })
  const response = await start()
  expect(response.status).toBe(201)
  expect(response.headers.get("access-control-expose-headers")).toBe("Location")
  expect((await start()).status).toBe(401)
  const path = response.headers.get("location")!
  const id = path.split("/").pop()!
  expect((await claim(id, other) as Response).status).toBe(404)
  const legacyClaim = await claim(id + "&format=openai", token)
  expect(legacyClaim).toMatchObject({ translate: { model: liveModel, sessionId: id } })
  expect((await gateway(path + "/hangup", "voice-token", { method: "POST" })).status).toBe(404)
  expect((await gateway(path + "/hangup", token, { method: "POST" })).status).toBe(202)
  await tick()
  expect(listRealtimeCalls(workspace.id)).toEqual([])
})

test("browser protocol selects only realtime and maps Live transcripts and delegation through Rosetta", async () => {
  const upstreamEvents: unknown[] = []
  const upstream = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req, server) { if (!server.upgrade(req)) return new Response(null, { status: 400 }) },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: "session.started", session: { id: "private" } }))
        ws.send(JSON.stringify({ type: "input_transcript.added", item: { text: "hello", id: "user-1" } }))
        ws.send(JSON.stringify({ type: "turn.done", turn: { role: "user", transcript: "hello", id: "user-1" } }))
        ws.send(JSON.stringify({ type: "delegation.created", item: { type: "delegation", target: "client", id: "stale", content: [{ type: "input_text", text: "superseded" }] } }))
        ws.send(JSON.stringify({ type: "delegation.created", item: { type: "delegation", target: "client", id: "d", content: [{ type: "input_text", text: "hello" }] } }))
      },
      message(ws, data) {
        const event = JSON.parse(String(data))
        upstreamEvents.push(event)
        if (event.type === "delegation.context.append" && event.delegation_item_id === "d" && event.channel === "speakable") {
          ws.send(JSON.stringify({ type: "output_transcript.added", item: { text: "done" } }))
          ws.send(JSON.stringify({ type: "turn.done", turn: { role: "assistant", transcript: event.content[0].text } }))
          ws.send(JSON.stringify({ type: "session.closed" }))
        }
      },
    },
  })
  const relay = realtimeRelay()
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", websocket: relay.websocket, routes: { "/v1/realtime": { GET: relay.upgrade } } })
  try {
    setRealtimeCreateCallForTests(async () => ({
      sdp: "answer",
      async connect() {
        const ws = new WebSocket("ws://127.0.0.1:" + upstream.port)
        await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = reject })
        return ws
      },
      terminate: async () => true,
    }))
    const token = await secret({ type: "realtime", model: "codex/" + liveModel, tools: [liveDelegationTool] })
    const response = await gateway("/v1/realtime/calls", token, { method: "POST", headers: { "content-type": "application/sdp" }, body: "offer" })
    const id = response.headers.get("location")!.split("/").pop()!
    expect((await claim(id + "&format=native", token) as Response).status).toBe(400)
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/v1/realtime?call_id=${id}`, ["realtime", "openai-insecure-api-key." + token])
    const received: string[] = []
    await new Promise<void>((resolve, reject) => {
      ws.onerror = reject
      ws.onclose = () => resolve()
      ws.onmessage = ({ data }) => {
        const event = JSON.parse(data)
        received.push(event.type)
        if (event.type === "session.created") {
          ws.send(JSON.stringify({ type: "speech.append", text: "native command" }))
          ws.send(JSON.stringify({ type: "conversation.item.create", item: {
            type: "message", role: "user", content: [{ type: "input_text", text: "update" }],
          } }))
        }
        if (event.type === "conversation.item.input_audio_transcription.completed") {
          expect(event).toMatchObject({ item_id: "user-1", transcript: "hello" })
        }
        if (event.type === "response.function_call_arguments.done") {
          if (event.call_id === "stale") {
            const item = { type: "function_call_output", call_id: "stale", output: '{"status":"superseded"}' }
            ws.send(JSON.stringify({ type: "conversation.item.create", item }))
            ws.send(JSON.stringify({ type: "response.create" }))
            ws.send(JSON.stringify({ type: "conversation.item.create", item: { ...item, output: "stale replay" } }))
            return
          }
          const ask = { type: "response.create", response: { instructions: "Approve this?", tool_choice: "none" } }
          ws.send(JSON.stringify({ ...ask, response: { ...ask.response, output_modalities: ["audio"] } }))
          ws.send(JSON.stringify({ ...ask, response: { ...ask.response, instructions: "😀".repeat(501) } }))
          ws.send(JSON.stringify(ask))
          ws.send(JSON.stringify({ ...ask, response: { ...ask.response, instructions: "Check the next request." } }))
          expect(event).toMatchObject({ call_id: "d", name: "delegate_task", arguments: '{"task":"hello"}' })
          const output = JSON.stringify({ type: "conversation.item.create", item: { type: "function_call_output", call_id: event.call_id, output: "done" } })
          ws.send(output)
          ws.send(JSON.stringify({ type: "response.create" }))
          ws.send(output)
        }
        if (event.type === "response.output_audio_transcript.done" && event.transcript !== "done") reject(new Error("unexpected transcript"))
      }
    })
    expect(ws.protocol).toBe("realtime")
    expect(received[0]).toBe("session.created")
    expect(received).toContain("conversation.item.input_audio_transcription.delta")
    expect(received).toContain("conversation.item.input_audio_transcription.completed")
    expect(received).toContain("response.output_audio_transcript.delta")
    expect(received).toContain("response.output_audio_transcript.done")
    expect(received.filter(type => type === "error")).toHaveLength(5)
    expect(upstreamEvents).toEqual([
      { type: "session.context.append", content: [{ type: "input_text", text: "update" }] },
      { type: "session.context.append", channel: "speakable", content: [{ type: "input_text", text: "Approve this?" }] },
      { type: "session.context.append", channel: "speakable", content: [{ type: "input_text", text: "Check the next request." }] },
      { type: "delegation.context.append", delegation_item_id: "d", channel: "speakable", content: [{ type: "input_text", text: "done" }] },
    ])
    expect(received.at(-1)).toBe("session.closed")
    await tick()
    expect(listRealtimeCalls(workspace.id)).toEqual([])
  } finally { await Promise.all([server.stop(true), upstream.stop(true)]) }
})

test("Skydive keeps its account lock while standard WS shares accounts", async () => {
  const screen = { type: "realtime", model: "codex/skydive", drawing: true, instructions: "view only" }
  const auth = await secret(screen)
  let options: Record<string, unknown> | undefined
  setAdditionalTransportsForTests(async (_account, _offer, input) => { options = input; return { sdp: "answer" } })
  const created = await gateway("/v1/realtime/calls", auth, { method: "POST", headers: { "content-type": "application/sdp" }, body: "offer" })
  expect(created.status).toBe(201)
  expect(options).toMatchObject({ drawing: true, instructions: "view only" })
  const id = created.headers.get("location")!.split("/").pop()!
  const lease = await claim(id, auth)
  if (lease instanceof Response) throw new Error("missing lease")
  expect(await lease.connect()).toBeUndefined()
  const token = await secret({ type: "realtime", model: "gpt-realtime-2.1", instructions: "hello" })
  const direct = (model: string) => claimRealtimeCall(new Request("http://local/v1/realtime?model=" + model, { headers: { authorization: "Bearer " + token } }))
  expect((await direct("gpt-realtime") as Response).status).toBe(400)
  const call = await direct("codex/gpt-realtime-2.1")
  if (call instanceof Response) throw new Error("missing direct connection")
  expect(call.initial).toEqual({ type: "realtime", instructions: "hello" })
  const live = await createRealtimeCall(request())
  expect(live.status).toBe(201)
  expect((await createRealtimeCall(request())).status).toBe(409)
  expect(stopRealtimeCall(workspace.id, id)).toBe(true)
  expect(lease.signal.aborted).toBe(true)
  await tick()
  expect((await direct("gpt-realtime-2.1") as Response).status).toBe(401)
  call.close()
  stopRealtimeCall(workspace.id, live.headers.get("location")!.split("/").pop()!)
  await tick()
  expect(listRealtimeCalls(workspace.id)).toEqual([])
})

test("standard WS delivers session settings, model selection, initial events and closure", async () => {
  await runInWorkspace(workspace, () => upsertBudget({ apiKeyId: keyId, weeklyLimitMicros: 1000000, enabled: true }))
  const upstream = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req, server) { if (!server.upgrade(req)) return new Response(null, { status: 400 }) },
    websocket: {
      open(ws) { ws.send(JSON.stringify({ type: "session.created" })) },
      message(ws, data) { ws.send(data) },
    },
  })
  let selectedModel = ""
  setAdditionalTransportsForTests(undefined, async (_account, model, signal) => {
    selectedModel = model
    const socket = new WebSocket("ws://127.0.0.1:" + upstream.port)
    signal.addEventListener("abort", () => socket.close())
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = reject })
    return socket
  })
  const relay = realtimeRelay()
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", websocket: relay.websocket, routes: { "/v1/realtime": { GET: relay.upgrade } } })
  try {
    const token = await secret({ type: "realtime", model: "codex/gpt-realtime-2.1", audio: { output: { voice: "cedar" } } })
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/v1/realtime?model=gpt-realtime-2.1`, ["realtime", "openai-insecure-api-key." + token])
    const received: unknown[] = []
    await new Promise<void>((resolve, reject) => {
      ws.onerror = reject
      ws.onclose = () => resolve()
      ws.onmessage = ({ data }) => {
        received.push(JSON.parse(data))
        if (received.length === 2) stopRealtimeCall(workspace.id, listRealtimeCalls(workspace.id)[0]!.id)
      }
    })
    expect(selectedModel).toBe("gpt-realtime-2.1")
    const catalog = await gateway("/v1/realtime/capabilities", "voice-token")
    expect(await catalog.json()).toMatchObject({ data: expect.arrayContaining([expect.objectContaining({ id: "codex/gpt-realtime-2.1", status: "verified" })]) })
    expect(received).toEqual([{ type: "session.created" }, { type: "session.update", session: { type: "realtime", audio: { output: { voice: "cedar" } } } }])
  } finally { await Promise.all([server.stop(true), upstream.stop(true)]) }
})

test("standard WebRTC keeps browser data channels and offers audio-only sideband control", async () => {
  let connected = 0
  const socket = {} as WebSocket
  const session = { type: "realtime", model: "gpt-realtime", tools: [{ type: "function", name: "custom" }] }
  setRealtimeCreateCallForTests(async (_account, _sdp, _instructions, _signal, config) => {
    expect(config).toEqual(session)
    return {
      sdp: "answer",
      connect: async () => { connected++; return socket },
      terminate: async () => { terminateCount++; return true },
    }
  })
  async function start(sdp: string) {
    const form = new FormData()
    form.set("sdp", sdp)
    form.set("session", JSON.stringify(session))
    const response = await gateway("/v1/realtime/calls", "voice-token", { method: "POST", body: form })
    expect(response.status).toBe(201)
    return response.headers.get("location")!.split("/").pop()!
  }
  const sidebandId = await start("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n")
  expect((await claim(sidebandId, "other-token") as Response).status).toBe(404)
  const sideband = await claim(sidebandId)
  if (sideband instanceof Response) throw new Error("missing standard sideband")
  expect(sideband.translate).toBeUndefined()
  expect(await sideband.connect()).toBe(socket)

  const browserId = await start("v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n")
  const browser = await claim(browserId)
  if (browser instanceof Response) throw new Error("missing browser lease")
  expect(await browser.connect()).toBeUndefined()
  expect(connected).toBe(1)
  sideband.close()
  browser.close()
  await tick()
  expect(terminateCount).toBe(2)
  expect(listRealtimeCalls(workspace.id)).toEqual([])
})

test("records a standard sideband failure against its workspace without credentials", async () => {
  logs.clear(logs.admitWorkspace(workspace.id))
  setRealtimeCreateCallForTests(async () => ({
    sdp: "answer",
    connect: async () => { throw new StandardRealtimeSidebandError() },
    terminate: async () => true,
  }))
  const form = new FormData()
  form.set("sdp", "offer")
  form.set("session", JSON.stringify({ type: "realtime", model: "gpt-realtime-2.1-mini" }))
  const response = await createRealtimeCall(new Request("http://local/v1/realtime/calls", { method: "POST", headers: { authorization: "Bearer voice-token" }, body: form }))
  const id = response.headers.get("location")!.split("/").pop()!
  const call = await claim(id)
  if (call instanceof Response) throw new Error("missing standard sideband")
  await expect(call.connect()).rejects.toBeInstanceOf(StandardRealtimeSidebandError)
  const entry = logs.snapshot({ kind: "workspace", workspaceId: workspace.id }).entries.find(item => item.event === "gateway.realtime.sideband.failed")
  expect(entry?.details).toMatchObject({ apiKeyId: keyId, model: "gpt-realtime-2.1-mini" })
  expect(typeof entry?.details.accountId).toBe("string")
  expect(JSON.stringify(entry)).not.toContain("voice-token")
  call.close()
})

test("revoking an issuer during SDP upload blocks admission", async () => {
  const token = await secret(liveSession)
  let finishUpload!: () => void
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      finishUpload = () => { controller.enqueue(new TextEncoder().encode("offer")); controller.close() }
    },
  })
  const starting = gateway("/v1/realtime/calls", token, { method: "POST", headers: { "content-type": "application/sdp" }, body: stream })
  await tick()
  await runInWorkspace(workspace, () => rotateApiKey(keyId, "changed-while-uploading"))
  finishUpload()
  expect((await starting).status).toBe(401)
  expect(selected).toEqual([])
})

test("cancelled standard socket remains tracked until close without locking the account", async () => {
  const socket = Object.assign(new EventTarget(), { readyState: 0, close() { this.readyState = 2 } })
  setAdditionalTransportsForTests(undefined, async (_account, _model, signal, onSocket) => {
    onSocket!(socket as unknown as WebSocket)
    return new Promise<WebSocket>((_, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled"))))
  })
  const claim = await claimRealtimeCall(new Request("http://local/v1/realtime?model=gpt-realtime", { headers: { authorization: "Bearer voice-token" } }))
  if (claim instanceof Response) throw new Error("missing claim")
  const pending = claim.connect().catch(() => undefined)
  await tick()
  claim.close()
  await pending
  await tick()
  expect(listRealtimeCalls(workspace.id)[0]?.status).toBe("stopping")
  expect((await createRealtimeCall(request())).status).toBe(201)
  expect((await createRealtimeCall(request())).status).toBe(201)
  expect((await createRealtimeCall(request())).status).toBe(409)
  socket.readyState = WebSocket.CLOSED
  socket.dispatchEvent(new Event("close"))
  await tick()
  expect(listRealtimeCalls(workspace.id).some(call => call.model === "gpt-realtime")).toBe(false)
})

test("drain holds admission during pre-socket credential preparation", async () => {
  let finish!: () => void
  setAdditionalTransportsForTests(undefined, async () => {
    await new Promise<void>(resolve => { finish = resolve })
    throw new Error("cancelled")
  })
  const claim = await claimRealtimeCall(new Request("http://local/v1/realtime?model=gpt-realtime", { headers: { authorization: "Bearer voice-token" } }))
  if (claim instanceof Response) throw new Error("missing claim")
  const pending = claim.connect().catch(() => undefined)
  await tick()
  let drained = false
  const drain = drainGatewayExecutions(1000).then(() => { drained = true })
  await tick()
  expect(drained).toBe(false)
  expect(listRealtimeCalls(workspace.id)[0]?.status).toBe("stopping")
  finish()
  await Promise.all([pending, drain])
  expect(listRealtimeCalls(workspace.id)).toEqual([])
  resumeGatewayExecutions()
})

test("only explicit model denials remove accounts from realtime discovery", async () => {
  const { observeRealtimeFailure, realtimeCatalog } = await import("../codex/realtime-access")
  const { listProviders, listProviderApiKeys } = await import("../store")
  await runInWorkspace(workspace, async () => {
    const provider = (await listProviders())[0]!
    const accounts = await listProviderApiKeys(provider.id)
    const screen = () => realtimeCatalog(provider, [], accounts).find(row => row.model === "skydive")!
    const deny = (code: string) => Response.json({ error: { code } }, { status: 403 })
    await observeRealtimeFailure(deny("invalid_sdp"), accounts[0]!, "skydive")
    await observeRealtimeFailure(deny("model_access_denied"), accounts[1]!, "skydive")
    expect(screen().status).toBe("unverified")
    await observeRealtimeFailure(deny("model_access_denied"), accounts[0]!, "skydive")
    expect(screen().status).toBe("unavailable")
    expect(realtimeCatalog(provider, [], []).every(row => row.status === "unavailable")).toBe(true)
  })
  const result = await gateway("/v1/realtime/capabilities")
  expect((await result.json() as { data: { id: string }[] }).data.map(item => item.id)).not.toContain("codex/skydive")
})

import { proxyGatewayRequest } from "./gateway"
import { setCodexUpstreamFetchForTests } from "../codex/upstream"

test("budgeted keys can use the voice catalog, speech and file transcription without pricing", async () => {
  await runInWorkspace(workspace, () => upsertBudget({ apiKeyId: keyId, weeklyLimitMicros: 1000000, enabled: true }))
  const otherWorkspace = await createWorkspace("Audio workspace")
  await runInWorkspace(otherWorkspace, async () => {
    const key = await createApiKey("Budgeted audio key", "other-audio-token")
    await upsertBudget({ apiKeyId: key.id, weeklyLimitMicros: 1000000, enabled: true })
    const provider = await upsertProvider({ name: "Codex", prefix: "codex", baseUrl: "https://example.invalid", protocol: "openai-responses", authType: "bearer", headers: {}, enabled: true })
    await registerCodexCredential(provider.id, { accountId: "other-audio-account", name: "audio account", secrets: { accessToken: "test" } })
  })
  const audio = (path: string, init?: RequestInit) => proxyGatewayRequest(new Request("http://local/v1/audio/" + path, init))
  setCodexUpstreamFetchForTests((async (url: URL) => {
    if (String(url).includes("settings/voices")) return Response.json({ selected: "ember", voices: [{ voice: "ember" }] })
    if (String(url).includes("/transcribe")) return Response.json({ text: "Hello" })
    return new Response("ID3mp3", { headers: { "content-type": "audio/mpeg" } })
  }) as unknown as typeof fetch)
  try {
    expect((await audio("voices")).status).toBe(401)
    for (const token of ["voice-token", "other-audio-token"]) {
      const headers = { authorization: "Bearer " + token, "content-type": "application/json" }
      expect((await audio("unknown", { headers })).status).toBe(404)
      expect((await audio("voices", { headers })).status).toBe(200)
      const result = await audio("speech", { headers, method: "POST", body: JSON.stringify({ model: "codex/codex-speech", input: "Hello", language: "en" }) })
      expect(result.status).toBe(200)
      expect(await result.text()).toBe("ID3mp3")
      const form = new FormData()
      form.set("model", "codex/codex-transcribe")
      form.set("file", new File(["test audio"], "voice.wav", { type: "audio/wav" }))
      const transcription = await audio("transcriptions", { headers: { authorization: "Bearer " + token }, method: "POST", body: form })
      expect(transcription.status).toBe(200)
      expect(await transcription.json()).toEqual({ text: "Hello" })
    }
  } finally { setCodexUpstreamFetchForTests() }
})

const transcriptionSession = {
  type: "transcription",
  audio: { input: {
    format: { type: "audio/pcm", rate: 24000 },
    transcription: { model: "gpt-live-transcribe", languages: ["id"], keywords: ["RawRoute"] },
    turn_detection: null,
  } },
}

test("transcription secrets are single-use and isolated from conversation sessions", async () => {
  await runInWorkspace(workspace, () => upsertBudget({ apiKeyId: keyId, weeklyLimitMicros: 1000000, enabled: true }))
  const connect = (token: string, query = "intent=transcription") =>
    claimRealtimeCall(new Request("http://local/v1/realtime?" + query, { headers: { authorization: "Bearer " + token } }))
  for (const query of ["intent=other", "intent=transcription&call_id=a", "intent=transcription&model=gpt-realtime", "intent=transcription&intent=other"]) {
    expect((await connect("voice-token", query) as Response).status).toBe(400)
  }
  const conversation = await secret({ type: "realtime", model: "gpt-realtime" })
  expect((await connect(conversation) as Response).status).toBe(400)
  const token = await secret(transcriptionSession)
  expect((await connect(token, "model=gpt-realtime") as Response).status).toBe(400)
  const session = await connect(token)
  if (session instanceof Response) throw new Error("Expected a transcription lease")
  expect(session.initial).toEqual(transcriptionSession)
  expect((await connect(token) as Response).status).toBe(401)
  session.close()
})

test("live dictation relays partial text before commit and final text after commit", async () => {
  await runInWorkspace(workspace, () => upsertBudget({ apiKeyId: keyId, weeklyLimitMicros: 1000000, enabled: true }))
  const frames: unknown[] = []
  const transcript = "conversation.item.input_audio_transcription"
  const upstream = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req, server) { if (!server.upgrade(req)) return new Response(null, { status: 400 }) },
    websocket: {
      message(ws, data) {
        const frame = JSON.parse(data.toString())
        frames.push(frame)
        if (frame.type === "session.update") ws.send(JSON.stringify({ type: "session.updated", session: frame.session }))
        if (frame.type === "input_audio_buffer.append") ws.send(JSON.stringify({ type: transcript + ".delta", item_id: "speech", content_index: 0, delta: "Halo" }))
        if (frame.type === "input_audio_buffer.commit") ws.send(JSON.stringify({ type: transcript + ".completed", item_id: "speech", content_index: 0, transcript: "Halo!" }))
      },
    },
  })
  setAdditionalTransportsForTests(undefined, async (_account, model, signal) => {
    expect(model).toBe("gpt-live-transcribe")
    const socket = new WebSocket("ws://127.0.0.1:" + upstream.port)
    signal.addEventListener("abort", () => socket.close())
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = reject })
    return socket
  })
  const relay = realtimeRelay()
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", websocket: relay.websocket, routes: { "/v1/realtime": { GET: relay.upgrade } } })
  try {
    const Client = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket
    const ws = new Client(`ws://127.0.0.1:${server.port}/v1/realtime?intent=transcription`, { headers: { authorization: "Bearer voice-token" } })
    const session = structuredClone(transcriptionSession)
    session.audio.input.transcription.model = "codex/gpt-live-transcribe"
    const received: unknown[] = []
    await new Promise<void>((resolve, reject) => {
      ws.onerror = reject
      ws.onclose = () => resolve()
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "session.update", session: { type: "realtime" } }))
        ws.send(JSON.stringify({ type: "session.update", session }))
      }
      ws.onmessage = ({ data }) => {
        const event = JSON.parse(data)
        received.push(event)
        if (event.type === "session.updated") ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: "AAAAAA==" }))
        if (event.type === transcript + ".delta") ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }))
        if (event.type === transcript + ".completed") ws.close()
      }
    })
    expect(frames).toEqual([
      { type: "session.update", session: transcriptionSession },
      { type: "input_audio_buffer.append", audio: "AAAAAA==" },
      { type: "input_audio_buffer.commit" },
    ])
    expect(received).toMatchObject([
      { type: "error" }, { type: "session.updated", session },
      { type: transcript + ".delta", delta: "Halo" }, { type: transcript + ".completed", transcript: "Halo!" },
    ])
  } finally { await Promise.all([server.stop(true), upstream.stop(true)]) }
})

function standardRequest(model = "gpt-realtime-2.1-mini") {
  const form = new FormData()
  form.set("sdp", "offer")
  form.set("session", JSON.stringify({ type: "realtime", model, instructions: "hi", turn_detection: { type: "server_vad" } }))
  return new Request("http://local/v1/realtime/calls", { method: "POST", headers: { authorization: "Bearer voice-token" }, body: form })
}

test("standard realtime calls accept raw SDP by model and run concurrently per account", async () => {
  const raw = await createRealtimeCall(new Request("http://local/v1/realtime/calls?model=gpt-realtime-2.1-mini", {
    method: "POST", headers: { authorization: "Bearer voice-token", "content-type": "application/sdp" }, body: "offer",
  }))
  expect(raw.status).toBe(201)
  expect(await raw.text()).toBe("answer")
  // Standard sessions are not exclusive: more concurrent calls than accounts still start.
  expect((await createRealtimeCall(standardRequest())).status).toBe(201)
  expect((await createRealtimeCall(standardRequest())).status).toBe(201)
  expect((await createRealtimeCall(standardRequest())).status).toBe(201)
  for (const call of listRealtimeCalls(workspace.id)) stopRealtimeCall(workspace.id, call.id)
  await tick()
  expect(listRealtimeCalls(workspace.id)).toEqual([])
})

test("raw SDP for Codex Live without the fixed delegate_task tool is rejected", async () => {
  const response = await createRealtimeCall(new Request(`http://local/v1/realtime/calls?model=${liveModel}`, {
    method: "POST", headers: { authorization: "Bearer voice-token", "content-type": "application/sdp" }, body: "offer",
  }))
  expect(response.status).toBe(400)
  expect(selected).toEqual([])
})

test("direct standard WebSocket accepts other realtime model IDs", async () => {
  const call = await claimRealtimeCall(new Request("http://local/v1/realtime?model=gpt-4o-realtime-preview", { headers: { authorization: "Bearer voice-token" } }))
  expect(call instanceof Response).toBe(false)
  if (!(call instanceof Response)) call.close()
  await tick()
  expect(listRealtimeCalls(workspace.id)).toEqual([])
})

test("a standard WebRTC data-channel call survives the sideband claim timeout", async () => {
  jest.useFakeTimers()
  try {
    const form = new FormData()
    form.set("sdp", "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n")
    form.set("session", JSON.stringify({ type: "realtime", model: "gpt-realtime" }))
    const response = await createRealtimeCall(new Request("http://local/v1/realtime/calls", {
      method: "POST", headers: { authorization: "Bearer voice-token" }, body: form,
    }))
    expect(response.status).toBe(201)
    jest.advanceTimersByTime(61_000)
    await Promise.resolve()
    expect(listRealtimeCalls(workspace.id)).toHaveLength(1)
    expect(terminateCount).toBe(0)
  } finally {
    jest.useRealTimers()
  }
})
