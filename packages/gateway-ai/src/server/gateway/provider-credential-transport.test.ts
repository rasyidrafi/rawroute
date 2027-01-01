import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { closeLocalDatabase, getDatabase } from "@rawroute/platform/server/database"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { _resetMemoryBackend, deleteProvider, deleteProviderApiKey, getProvider, getProviderCredentialRoutingSnapshot, upsertProvider, upsertProviderApiKey, withProviderCredentialRoutingSnapshot } from "../store"
import { saveModelEditor } from "../model-configurations"
import { normalizeRoutingFailure } from "./gateway"
import type { Protocol } from "../../contracts/domain"
import { resolveGatewayModel, type ResolvedGatewayModel } from "./model-resolution"
import { createProviderCredentialScheduler, type ProviderCredentialScheduler } from "./provider-credential-scheduler"
import { GatewayRetry } from "./retry"
import { RetryTraffic } from "./retry-traffic"
import { prepareProviderRequest, proxyToProvider } from "./transport"

const encoder = new TextEncoder()
const ownerWorkspace = { id: "provider-credential-owner", storageMode: "scoped" as const }
const caller = { workspaceId: "provider-credential-consumer", gatewayKeyId: "gateway-key-one" }
const originalFetch = globalThis.fetch

let providerId: string
let resolved: ResolvedGatewayModel
let scheduler: ProviderCredentialScheduler
let now: number
let providerSequence = 0
let retryTraffic: RetryTraffic

async function setupProvider(keys: Array<{ name: string; key: string; rpmLimit?: number; maxConcurrency?: number; priority?: number; accountId?: string }>) {
  const provider = await upsertProvider({
    name: "Synthetic Responses Provider",
    prefix: `synthetic${++providerSequence}`,
    baseUrl: "https://responses.synthetic.invalid",
    protocol: "openai-responses",
    authType: "bearer",
    headers: {},
    enabled: true,
  })
  providerId = provider.id
  const credentials = []
  for (const input of keys) credentials.push(await upsertProviderApiKey(providerId, { ...input, enabled: true }))
  resolved = {
    upstreamModel: "synthetic/model",
    upstreamProtocol: "openai-responses",
    pricingGatewayModelId: "synthetic/model",
    modelName: "Synthetic model",
    reasoningSummaries: false,
    providerId,
    providerPrefix: provider.prefix,
    promptCacheKey: false,
    upstream: {
      baseUrl: provider.baseUrl,
      protocol: "openai-responses",
      authType: "bearer",
      headers: {},
      apiKeys: credentials,
      codex: false,
    },
  }
}

async function invoke(payload: Record<string, unknown>, headers: Record<string, string> = {}, callerIdentity = caller, model = resolved, signal?: AbortSignal, retry?: GatewayRetry) {
  const body = encoder.encode(JSON.stringify(payload))
  const request = new Request("http://rawroute.test/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
    ...(signal ? { signal } : {}),
  })
  const prepared = prepareProviderRequest(body, model, "openai-responses")
  return runInWorkspace(ownerWorkspace, () => proxyToProvider(request, model, prepared, "openai-responses", callerIdentity, scheduler, retry ?? new GatewayRetry({ traffic: retryTraffic })))
}

function jsonResponse(id: string, outputId = `${id}-item`) {
  return Response.json({ id, output: [{ id: outputId, type: "message", role: "assistant", content: [] }] })
}

function requestForProtocol(protocol: Protocol) {
  if (protocol === "openai-chat") return { model: "synthetic/model", messages: [{ role: "user", content: "hello" }], max_completion_tokens: 16 }
  if (protocol === "anthropic-messages") return { model: "synthetic/model", max_tokens: 16, messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] }
  return { model: "synthetic/model", input: "hello" }
}

function responseForProtocol(protocol: Protocol) {
  if (protocol === "openai-chat") return {
    id: "chatcmpl-synthetic", object: "chat.completion", created: 1, model: "synthetic/model",
    choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }
  if (protocol === "anthropic-messages") return {
    id: "msg_synthetic", type: "message", role: "assistant", content: [{ type: "text", text: "hello" }],
    model: "synthetic/model", stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  }
  return {
    id: "resp_synthetic", object: "response", status: "completed", model: "synthetic/model",
    output: [{ id: "item_synthetic", type: "message", role: "assistant", content: [{ type: "output_text", text: "hello", annotations: [] }] }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  }
}

beforeEach(async () => {
  await closeLocalDatabase()
  Object.assign(process.env, { NODE_ENV: "test", STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  _resetMemoryBackend()
  now = 0
  retryTraffic = new RetryTraffic()
  scheduler = createProviderCredentialScheduler({ now: () => now })
  await runInWorkspace(ownerWorkspace, async () => {
    await setupProvider([{ name: "First", key: "synthetic-key-first" }, { name: "Second", key: "synthetic-key-second" }])
  })
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  await closeLocalDatabase()
  Object.assign(process.env, { STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  _resetMemoryBackend()
})

describe("retry credential ordering", () => {
  test("prioritizes a Codex probe without disturbing rotation or repeatedly serializing targets", async () => {
    const retry = new GatewayRetry({ traffic: new RetryTraffic() })
    const apiKeys = Array.from({ length: 64 }, (_, index) => ({
      ...resolved.upstream!.apiKeys[0]!, id: `oauth-${index}`, credentialKind: "codex-oauth" as const,
    }))
    const model = { ...resolved, upstream: { ...resolved.upstream!, codex: true, apiKeys } }
    const keys = apiKeys.map(key => retry.key(ownerWorkspace.id, providerId, model.upstreamModel, key.id))
    retry.dispatched(keys[2]!)
    const serialize = spyOn(retry, "key")
    const checked = spyOn(retry, "canDispatch").mockReturnValue(false)
    const body = encoder.encode(JSON.stringify(requestForProtocol("openai-responses")))
    const prepared = prepareProviderRequest(body, model, "openai-responses")
    await runInWorkspace(ownerWorkspace, () => proxyToProvider(new Request("http://rawroute.test"), model, prepared, "openai-responses", caller, scheduler, retry, keys[5]))
    expect(checked.mock.calls.map(([key]) => key)).toEqual([keys[5], keys[3], keys[4], ...keys.slice(6), ...keys.slice(0, 3)])
    expect(serialize.mock.calls.length).toBeLessThanOrEqual(2 * keys.length)
  })

  test("an ordinary probe cannot override a pinned retry target", async () => {
    const retry = new GatewayRetry({ traffic: new RetryTraffic() })
    const keys = resolved.upstream!.apiKeys.map(key => retry.key(ownerWorkspace.id, providerId, resolved.upstreamModel, key.id))
    retry.pin(keys[1]!)
    const sent: Array<string | null> = []
    globalThis.fetch = (async (_url, init) => {
      sent.push(new Headers(init?.headers).get("authorization"))
      return jsonResponse("retry-pinned")
    }) as typeof fetch
    const body = encoder.encode(JSON.stringify(requestForProtocol("openai-responses")))
    const prepared = prepareProviderRequest(body, resolved, "openai-responses")
    await runInWorkspace(ownerWorkspace, () => proxyToProvider(new Request("http://rawroute.test", { method: "POST", body }), resolved, prepared, "openai-responses", caller, scheduler, retry, keys[0]))
    expect(sent).toEqual(["Bearer synthetic-key-second"])
  })
})

describe("Muse Ember Responses tool namespaces", () => {
  const namespace = "mcp__t3_code"
  const functionTool = (name: string) => ({ type: "function", name, parameters: { type: "object", properties: {} } })
  const bash = functionTool("bash")
  const requestSecret = functionTool("request_secret")
  const removed = functionTool("subagent_spawn")
  const tools = [
    { type: "namespace", name: "muse", tools: [bash, removed] },
    { type: "namespace", name: namespace, tools: [requestSecret] },
  ]
  const call = (name: string, id = "1") => ({ type: "function_call", id: `item-${id}`, call_id: `call-${id}`, name, arguments: "{}" })
  const model = (): ResolvedGatewayModel => ({
    ...resolved, upstreamModel: "muse-ember-1-1",
    requestDefaults: { payload: { $transforms: [
      { op: "filter", path: "tools", where: { type: "namespace", name: "muse" }, field: "tools", remove: { name: { startsWith: "subagent_" } } },
    ] } },
  })

  test("passes tool declarations through the existing filter and restores only bare MCP calls in JSON", async () => {
    const output = [call("request_secret"), { ...call("bash", "2"), namespace: "muse" }, call("subagent_spawn", "3")]
    const bodies: Record<string, unknown>[] = []
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      expect(new URL(url).pathname).toBe("/v1/responses")
      bodies.push(JSON.parse(String(init.body)))
      return Response.json({ id: "synthetic-muse-json", output, usage: { input_tokens: 3, output_tokens: 2 } })
    }) as unknown as typeof fetch
    const payload = { model: "alias", input: "Synthetic request", tools }
    const result = await invoke(payload, {}, caller, model())
    const restored = { ...output[0], namespace }
    expect(await result.response.json()).toEqual({
      id: "synthetic-muse-json", output: [restored, ...output.slice(1)], usage: { input_tokens: 3, output_tokens: 2 },
    })
    expect(bodies[0]?.tools).toEqual([{ ...tools[0], tools: [bash] }, tools[1]])
    const input = [restored, { type: "function_call_output", call_id: "call-1", output: "synthetic only" }]
    await invoke({ ...payload, input }, {}, caller, model())
    expect(bodies[1]?.input).toEqual(input)
  })

  test("repairs streamed item and completion events without changing IDs, arguments, or non-call frames", async () => {
    const item = call("request_secret")
    const native = { ...call("bash", "2"), namespace: "muse" }
    const events = [
      { type: "response.output_item.added", item: { ...item, arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: item.id, delta: item.arguments },
      { type: "response.function_call_arguments.done", item_id: item.id, name: item.name, arguments: item.arguments },
      { type: "response.output_item.done", item },
      { type: "response.output_item.done", item: native },
      { type: "response.completed", response: { id: "synthetic-muse-sse", output: [item, native], usage: { input_tokens: 3, output_tokens: 2 } } },
    ].map((event, sequence_number) => ({ ...event, sequence_number }))
    const frames = events.map((event, i) => {
      const data = JSON.stringify(event)
      const lines = i === 0 ? `data: {\r\ndata: ${data.slice(1)}` : `data: ${data}`
      return `event: ${event.type}\r\nid: ${i}\r\n${lines}\r\n\r\n`
    })
    const comment = ": keepalive – synthetic\r\nretry: 1000\r\n\r\n"
    const bytes = encoder.encode(comment + frames.join("") + "data: [DONE]\r\n\r\n")
    globalThis.fetch = (async () => new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 13) controller.enqueue(bytes.slice(i, i + 13))
        controller.close()
      },
    }), { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch
    const result = await invoke({ model: "alias", input: "Synthetic request", tools, stream: true }, {}, caller, model())
    const text = await result.response.text()
    expect(text.startsWith(comment + "event: response.output_item.added\r\nid: 0\r\n")).toBe(true)
    expect(text).toContain(frames[1]!)
    expect(text).toContain(frames[4]!)
    expect(text.endsWith("data: [DONE]\r\n\r\n")).toBe(true)
    const parsed = [...text.matchAll(/^data: (\{.*\})\r?$/gm)].map(match => JSON.parse(match[1]!))
    expect(parsed).toEqual([
      { ...events[0], item: { ...item, arguments: "", namespace } },
      events[1], { ...events[2], namespace }, { ...events[3], item: { ...item, namespace } }, events[4],
      { ...events[5], response: { ...events[5]!.response, output: [{ ...item, namespace }, native] } },
    ])
    expect(await result.streamUsage).toMatchObject({ usage: { input: 3, output: 2 } })
  })

  test("canceling a rewritten stream aborts the upstream request", async () => {
    let upstreamSignal: AbortSignal | null | undefined
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      upstreamSignal = init.signal
      return new Response(new ReadableStream({
        start(controller) {
          const event = { type: "response.output_item.added", item: call("request_secret") }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
        },
      }), { headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    const result = await invoke({ model: "alias", input: "Synthetic request", tools, stream: true }, {}, caller, model())
    const reader = result.response.body!.getReader()
    const { value } = await reader.read()
    expect(new TextDecoder().decode(value)).toContain(`"namespace":"${namespace}"`)
    await reader.cancel("test cancellation")
    expect(upstreamSignal?.aborted).toBe(true)
    expect(await result.streamUsage).toMatchObject({ completedNormally: false })
  })

  test("does not guess across collisions, restrictions, filtering, or other models", async () => {
    const item = call("request_secret")
    const output = [item, { ...item, namespace: "already_present" }]
    globalThis.fetch = (async () => Response.json({ output, tools })) as unknown as typeof fetch
    const payload = { model: "alias", input: "Synthetic request", tools }
    const filtered = { ...model(), customPayload: { $transforms: [
      { op: "filter", path: "tools", where: { type: "namespace", name: namespace }, field: "tools", remove: { name: "request_secret" } },
    ] } }
    const cases = [
      [payload, resolved],
      [payload, filtered],
      [{ ...payload, tool_choice: "none" }, model()],
      [{ ...payload, tool_choice: { type: "allowed_tools", mode: "auto", tools: [bash] } }, model()],
      [{ ...payload, tools: [...tools, requestSecret] }, model()],
      [{ ...payload, tools: [...tools, { ...tools[0], name: "mcp__other_server", tools: [requestSecret] }] }, model()],
      [{ ...payload, tools: [{ ...tools[0], tools: [bash, requestSecret] }, tools[1]] }, model()],
      [{ ...payload, tools: [] }, model()],
    ] as const
    for (const [input, target] of cases) {
      const { response } = await invoke(input, {}, caller, target)
      expect(await response.json()).toEqual({ output, tools })
    }
    const { response } = await invoke(payload, {}, caller, { ...model(), upstreamModel: "muse-ember-1.1" })
    expect(await response.json()).toEqual({ output: [{ ...item, namespace }, output[1]], tools })
  })
})

describe("ordinary provider credential transport", () => {
  test("outbound cross-protocol defaults respect dropped client values and mapped fields", async () => {
    const bodies: Record<string, unknown>[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)))
      if (String(input).includes("/messages")) return Response.json(responseForProtocol("anthropic-messages"))
      return jsonResponse("cross-protocol")
    }) as unknown as typeof fetch
    const model: ResolvedGatewayModel = { ...resolved, reasoningSummaries: true, requestDefaults: { payload: { temperature: 0.8, top_p: 0.9, max_output_tokens: 50, text: { format: { type: "text" }, verbosity: "high" } }, reasoning: { mode: "override", effort: "high" } } }
    const send = async (payload: Record<string, unknown>, client: Protocol, target = model) => {
      const body = encoder.encode(JSON.stringify(payload))
      const prepared = prepareProviderRequest(body, target, client)
      const request = new Request("http://rawroute.test/v1/messages", { method: "POST", body })
      await runInWorkspace(ownerWorkspace, () => proxyToProvider(request, target, prepared, client, caller, scheduler, new GatewayRetry({ traffic: retryTraffic })))
    }
    await send({ model: "x", messages: [{ role: "user", content: "hello" }], max_tokens: null, temperature: null, top_p: 0, response_format: null, verbosity: null }, "openai-chat")
    expect(bodies[0]!.temperature).toBeUndefined()
    expect(bodies[0]!.top_p).toBe(0)
    expect(bodies[0]!.max_output_tokens).toBeUndefined()
    expect(bodies[0]!.text).toBeUndefined()
    expect(bodies[0]!.reasoning).toEqual({ effort: "high" })
    await send({ model: "x", max_tokens: 32, messages: [{ role: "user", content: "hello" }], thinking: null }, "anthropic-messages", { ...model, requestDefaults: undefined })
    expect(bodies[1]!.reasoning).toBeUndefined()
    expect(bodies[1]!.max_output_tokens).toBe(32)
    await send({ model: "x", messages: [{ role: "user", content: "hello" }], max_completion_tokens: null, parallel_tool_calls: false, metadata: { user_id: null } }, "openai-chat", { ...model, requestDefaults: { payload: { max_output_tokens: 50, parallel_tool_calls: true, metadata: { user_id: "default", other: "added" } } } })
    expect(bodies[2]!.max_output_tokens).toBeUndefined()
    expect(bodies[2]!.parallel_tool_calls).toBe(false)
    expect(bodies[2]!.metadata).toEqual({ user_id: null, other: "added" })
    await runInWorkspace(ownerWorkspace, async () => upsertProvider({ ...await getProvider(providerId), originalId: providerId, protocol: "openai-chat" }))
    const chatModel: ResolvedGatewayModel = { ...resolved, upstreamProtocol: "openai-chat", upstream: { ...resolved.upstream!, protocol: "openai-chat" }, requestDefaults: { payload: { max_completion_tokens: 50, temperature: 0.8, response_format: { type: "text" } } } }
    await send({ model: "x", input: "hello", max_output_tokens: null, temperature: null, text: { format: null } }, "openai-responses", chatModel)
    expect(bodies[3]!.max_completion_tokens).toBeUndefined()
    expect(bodies[3]!.temperature).toBeUndefined()
    expect(bodies[3]!.response_format).toBeUndefined()
    await runInWorkspace(ownerWorkspace, async () => upsertProvider({ ...await getProvider(providerId), originalId: providerId, protocol: "openai-responses" }))
    await send({ model: "x", max_tokens: 32, system: null, messages: [{ role: "user", content: "hello" }] }, "anthropic-messages", { ...resolved, requestDefaults: { payload: { instructions: "default" } } })
    expect(bodies[4]!.instructions).toBeUndefined()
    await send({ model: "x", max_tokens: 32, messages: [{ role: "user", content: "hello" }] }, "anthropic-messages", { ...resolved, requestDefaults: { payload: { instructions: "default" } } })
    expect(bodies[5]!.instructions).toBe("default")
    await send({ model: "x", messages: [{ role: "system", content: "client" }, { role: "user", content: "hello" }] }, "openai-chat", { ...resolved, requestDefaults: { payload: { instructions: "default" } } })
    expect(bodies[6]!.instructions).toBeUndefined()
    await runInWorkspace(ownerWorkspace, async () => upsertProvider({ ...await getProvider(providerId), originalId: providerId, protocol: "anthropic-messages" }))
    const anthropicModel: ResolvedGatewayModel = { ...resolved, upstreamProtocol: "anthropic-messages", upstream: { ...resolved.upstream!, protocol: "anthropic-messages" }, requestDefaults: { payload: { system: "default" } } }
    await send({ model: "x", input: "hello", instructions: null }, "openai-responses", anthropicModel)
    expect(bodies[7]!.system).toBeUndefined()
    await send({ model: "x", input: [{ role: "system", content: "" }, { role: "user", content: "hello" }] }, "openai-responses", anthropicModel)
    expect(bodies[8]!.system).toBeUndefined()
    await send({ model: "x", messages: [{ role: "developer", content: "" }, { role: "user", content: "hello" }] }, "openai-chat", anthropicModel)
    expect(bodies[9]!.system).toEqual([{ type: "text", text: "" }])
    await send({ model: "x", input: "hello" }, "openai-responses", anthropicModel)
    expect(bodies[10]!.system).toBe("default")
  })

  test("fills nested model defaults without replacing client values and respects reasoning policy", () => {
    const model = { ...resolved, reasoningSummaries: true, requestDefaults: { payload: { metadata: { keep: "default", added: false }, temperature: 0.7 }, reasoning: { mode: "override" as const, effort: "high" } } }
    const prepare = (payload: Record<string, unknown>, target: ResolvedGatewayModel = model, protocol: Protocol = "openai-responses") => JSON.parse(new TextDecoder().decode(prepareProviderRequest(encoder.encode(JSON.stringify(payload)), target, protocol).body))
    const body = prepare({ model: "x", input: "hi", metadata: { keep: null }, temperature: 0 })
    expect(body.metadata).toEqual({ keep: null, added: false })
    expect(body.temperature).toBe(0)
    expect(body.reasoning).toEqual({ effort: "high" })
    expect(prepare({ model: "x", input: "hi" }, { ...model, customPayload: { reasoning: { effort: "low" } } }).reasoning).toEqual({ effort: "high" })
    expect(prepare({ model: "x", messages: [{ role: "user", content: "hi" }], reasoning_effort: "low" }, model, "openai-chat").reasoning.effort).toBe("high")
    expect(prepare({ model: "x", input: "hi" }, { ...model, reasoningPolicy: true }).reasoning).toBeUndefined()
    expect(prepare({ model: "x", input: "hi" }, { ...model, requestDefaults: { ...model.requestDefaults, reasoning: { mode: "provider-default" as const, effort: "" } } }).reasoning).toBeUndefined()
  })
  test("reads provider enablement and credentials from one fresh SQLite snapshot", async () => {
    await closeLocalDatabase()
    Object.assign(process.env, { STORAGE_BACKEND: "sqlite", SQLITE_PATH: ":memory:" })
    _resetMemoryBackend()
    let credentialId = ""
    await runInWorkspace(ownerWorkspace, async () => {
      await setupProvider([{ name: "SQLite credential", key: "sqlite-current-key" }])
      credentialId = resolved.upstream!.apiKeys[0]!.id
      const snapshot = await getProviderCredentialRoutingSnapshot(providerId)
      expect(snapshot.provider?.enabled).toBe(true)
      expect(snapshot.apiKeys.map((credential) => credential.id)).toEqual([credentialId])
      let updateCommitted = false
      let update: Promise<unknown> | undefined
      let writeWasBlockedInsideSnapshot = false
      const dispatchSnapshot = await withProviderCredentialRoutingSnapshot(providerId, (current) => {
        update = upsertProvider({ originalId: providerId, baseUrl: "https://committed-after-dispatch.synthetic.invalid/v1" }).then((value) => {
          updateCommitted = true
          return value
        })
        writeWasBlockedInsideSnapshot = !updateCommitted
        return current
      })
      expect(writeWasBlockedInsideSnapshot).toBe(true)
      expect(dispatchSnapshot.provider?.baseUrl).toBe(resolved.upstream!.baseUrl)
      await update
      expect((await getProviderCredentialRoutingSnapshot(providerId)).provider?.baseUrl).toBe("https://committed-after-dispatch.synthetic.invalid/v1")
      await upsertProviderApiKey(providerId, { originalId: credentialId, enabled: false })
      const updated = await getProviderCredentialRoutingSnapshot(providerId)
      expect(updated.apiKeys[0]?.enabled).toBe(false)
    })
  })

  test("does not dispatch if the credential snapshot transaction fails to commit", async () => {
    await closeLocalDatabase()
    Object.assign(process.env, { STORAGE_BACKEND: "sqlite", SQLITE_PATH: ":memory:" })
    _resetMemoryBackend()
    await runInWorkspace(ownerWorkspace, () => setupProvider([{ name: "SQLite dispatch", key: "sqlite-dispatch-key", rpmLimit: 1 }]))
    scheduler = createProviderCredentialScheduler({ now: () => now })
    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls++
      return jsonResponse("must-not-dispatch")
    }) as unknown as typeof fetch

    const database = getDatabase()
    const run = database.run.bind(database)
    let failCommit = true
    const runSpy = spyOn(database, "run").mockImplementation((query, ...bindings) => {
      if (query === "COMMIT" && failCommit) {
        failCommit = false
        throw new Error("injected SQLite commit failure")
      }
      return run(query, ...bindings)
    })
    try {
      const response = await invoke({ model: "synthetic/model", input: "commit failure" })
      expect(response.response.status).toBe(503)
      expect((await response.response.json()).error.code).toBe("provider_configuration_unavailable")
      expect(fetchCalls).toBe(0)
      expect(failCommit).toBe(false)
    } finally {
      runSpy.mockRestore()
    }

    const reusable = await runInWorkspace(ownerWorkspace, () => scheduler.acquire({
      ownerWorkspaceId: ownerWorkspace.id,
      providerId,
      credentials: resolved.upstream!.apiKeys,
    }))
    expect(reusable.ok).toBe(true)
    if (reusable.ok) reusable.release()
  })

  test("commits before dispatch and releases the database queue while the upstream is pending", async () => {
    await closeLocalDatabase()
    Object.assign(process.env, { STORAGE_BACKEND: "sqlite", SQLITE_PATH: ":memory:" })
    _resetMemoryBackend()
    await runInWorkspace(ownerWorkspace, () => setupProvider([{ name: "SQLite dispatch", key: "sqlite-live-key" }]))
    scheduler = createProviderCredentialScheduler({ now: () => now })

    const database = getDatabase()
    const run = database.run.bind(database)
    let commitCompleted = false
    const runSpy = spyOn(database, "run").mockImplementation((query, ...bindings) => {
      const result = run(query, ...bindings)
      if (query === "COMMIT") commitCompleted = true
      return result
    })
    let markFetchStarted!: () => void
    const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve })
    let finishFetch!: (response: Response) => void
    const upstreamPending = new Promise<Response>((resolve) => { finishFetch = resolve })
    let wasCommittedAtDispatch = false
    let dispatchedUrl = ""
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      wasCommittedAtDispatch = commitCompleted
      dispatchedUrl = String(input)
      markFetchStarted()
      return upstreamPending
    }) as unknown as typeof fetch

    const requestPending = invoke({ model: "synthetic/model", input: "hold response" })
    await fetchStarted
    runSpy.mockRestore()
    const providerUpdate = runInWorkspace(ownerWorkspace, () => upsertProvider({
      originalId: providerId,
      baseUrl: "https://new-config.synthetic.invalid/v1",
    }))
    let timeout: ReturnType<typeof setTimeout> | undefined
    const updateFinished = await Promise.race([
      providerUpdate.then(() => true),
      new Promise<boolean>((resolve) => { timeout = setTimeout(() => resolve(false), 1_000) }),
    ])
    if (timeout) clearTimeout(timeout)
    finishFetch(jsonResponse("sqlite-pending-response"))
    await providerUpdate
    const result = await requestPending
    expect(wasCommittedAtDispatch).toBe(true)
    expect(updateFinished).toBe(true)
    expect(dispatchedUrl).toContain("responses.synthetic.invalid")
    expect(result.response.status).toBe(200)
  })

  test("does not send a rotated secret to a stale provider endpoint", async () => {
    const oldModel = structuredClone(resolved)
    const oldProvider = await runInWorkspace(ownerWorkspace, () => getProvider(providerId))
    const oldCredential = oldModel.upstream!.apiKeys[0]!
    await runInWorkspace(ownerWorkspace, async () => {
      await upsertProvider({ originalId: providerId, baseUrl: "https://replacement.synthetic.invalid/v1", authType: "x-api-key", headers: { "x-provider-generation": "new" } })
      await upsertProviderApiKey(providerId, { originalId: oldCredential.id, key: "replacement-secret" })
    })

    const sent: Array<{ url: string; authorization: string | null; apiKey: string | null }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      sent.push({ url: String(input), authorization: headers.get("authorization"), apiKey: headers.get("x-api-key") })
      return jsonResponse("must-not-send")
    }) as unknown as typeof fetch
    const stale = await invoke({ model: "synthetic/model", input: "stale resolution" }, {}, caller, oldModel)
    expect(stale.response.status).toBe(503)
    expect((await stale.response.json()).error.code).toBe("provider_configuration_changed")
    expect(sent).toHaveLength(0)

    await runInWorkspace(ownerWorkspace, async () => {
      await upsertProvider({
        originalId: providerId,
        baseUrl: oldProvider!.baseUrl,
        protocol: oldProvider!.protocol,
        authType: oldProvider!.authType,
        headers: oldProvider!.headers,
        supportPromptCacheKey: oldProvider!.supportPromptCacheKey,
        enabled: oldProvider!.enabled,
      })
      await upsertProviderApiKey(providerId, { originalId: oldCredential.id, key: oldCredential.key })
    })
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      sent.push({ url: String(input), authorization: headers.get("authorization"), apiKey: headers.get("x-api-key") })
      const used = oldModel.upstream!.apiKeys.find((credential) => `Bearer ${credential.key}` === headers.get("authorization"))!
      await runInWorkspace(ownerWorkspace, async () => {
        await upsertProvider({ originalId: providerId, baseUrl: "https://replacement.synthetic.invalid/v1", authType: "x-api-key", headers: { "x-provider-generation": "new" } })
        await upsertProviderApiKey(providerId, { originalId: used.id, key: "replacement-secret" })
      })
      return Response.json({ error: { message: "The old endpoint rejected its original key." } }, { status: 401 })
    }) as unknown as typeof fetch
    const changedDuringAttempt = await invoke({ model: "synthetic/model", input: "config changed during fallback" }, {}, caller, oldModel)
    expect(changedDuringAttempt.response.status).toBe(401)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).toContain("responses.synthetic.invalid")
    expect(sent[0]!.authorization).not.toBeNull()
    expect(oldModel.upstream!.apiKeys.map((credential) => `Bearer ${credential.key}`)).toContain(sent[0]!.authorization!)
    expect(sent[0]!.apiKey).toBeNull()
    expect(JSON.stringify(sent)).not.toContain("replacement-secret")
  })

  test("balances caller sessions, preserves same-session affinity, and leaves no-header routing on saved order", async () => {
    const calls: Array<{ authorization: string | null; body: Record<string, unknown> }> = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push({ authorization: new Headers(init?.headers).get("authorization"), body })
      return jsonResponse(`response-${calls.length}`)
    }) as unknown as typeof fetch

    await invoke({ model: "synthetic/model", input: "one" }, { "session-id": "session-a" })
    await invoke({ model: "synthetic/model", input: "two" }, { "session-id": "session-b" })
    await invoke({ model: "synthetic/model", input: "three" }, { "session-id": "session-a" })
    await invoke({ model: "synthetic/model", input: "without-session" })
    await invoke({ model: "synthetic/model", input: "without-session-again" })

    expect(calls[0]!.authorization).not.toBe(calls[1]!.authorization)
    expect(calls[0]!.authorization).toBe(calls[2]!.authorization)
    expect(calls[3]!.authorization).toBe(calls[4]!.authorization)
    expect(calls[0]!.body).not.toHaveProperty("prompt_cache_key")
  })

  test("passes Responses through a Chat provider override but rejects a later provider change", async () => {
    const model = await runInWorkspace(ownerWorkspace, async () => {
      await upsertProvider({ originalId: providerId, protocol: "openai-chat" })
      const gatewayModelId = `${resolved.providerPrefix}/ember`
      await saveModelEditor(providerId, undefined, { gatewayModelId, name: "Ember", upstreamModel: "ember" }, { protocolOverride: "openai-responses" })
      return resolveGatewayModel(gatewayModelId)
    })
    const payload = { model: model.pricingGatewayModelId, input: "hello" }
    const prepared = prepareProviderRequest(encoder.encode(JSON.stringify(payload)), model, "openai-responses")
    expect(prepared.converter).toBeUndefined()
    const urls: string[] = []
    globalThis.fetch = (async (url, init) => {
      urls.push(String(url))
      const body = await new Response(init?.body).json()
      expect(body).toMatchObject({ model: "ember", input: "hello" })
      expect(body.messages).toBeUndefined()
      return jsonResponse("passthrough")
    }) as typeof fetch
    const result = await invoke(payload, {}, caller, model)
    expect(result.response.status).toBe(200)
    expect((await result.response.json()).id).toBe("passthrough")
    await runInWorkspace(ownerWorkspace, () => upsertProvider({ originalId: providerId, protocol: "openai-responses" }))
    const stale = await invoke(payload, {}, caller, model)
    expect(stale.response.status).toBe(503)
    expect((await stale.response.json()).error.code).toBe("provider_configuration_changed")
    expect(urls).toEqual(["https://responses.synthetic.invalid/v1/responses"])
  })

  test("preserves each client/upstream protocol conversion path", async () => {
    for (const clientProtocol of ["openai-chat", "anthropic-messages", "openai-responses"] as const) {
      for (const upstreamProtocol of ["openai-chat", "anthropic-messages", "openai-responses"] as const) {
        if (clientProtocol === upstreamProtocol) continue
        await runInWorkspace(ownerWorkspace, () => upsertProvider({ originalId: providerId, protocol: upstreamProtocol }))
        const model: ResolvedGatewayModel = {
          ...resolved,
          upstreamProtocol,
          upstream: { ...resolved.upstream!, protocol: upstreamProtocol },
        }
        globalThis.fetch = (async () => Response.json(responseForProtocol(upstreamProtocol))) as unknown as typeof fetch
        const body = encoder.encode(JSON.stringify(requestForProtocol(clientProtocol)))
        const request = new Request(`http://rawroute.test/${clientProtocol}`, { method: "POST", body, headers: { "content-type": "application/json" } })
        const prepared = prepareProviderRequest(body, model, clientProtocol)
        const result = await runInWorkspace(ownerWorkspace, () => proxyToProvider(request, model, prepared, clientProtocol, caller, scheduler, new GatewayRetry({ traffic: retryTraffic })))
        expect(result.response.status).toBe(200)
        expect((await result.response.text()).length).toBeGreaterThan(0)
      }
    }
  })

  test("keeps converted Responses streams intact while observing upstream completion", async () => {
    await runInWorkspace(ownerWorkspace, () => upsertProvider({ originalId: providerId, protocol: "openai-chat" }))
    const model: ResolvedGatewayModel = {
      ...resolved,
      upstreamProtocol: "openai-chat",
      upstream: { ...resolved.upstream!, protocol: "openai-chat" },
    }
    const frames = [
      `data: ${JSON.stringify({ id: "chat-stream", object: "chat.completion.chunk", created: 1, model: "synthetic/model", choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: "chat-stream", object: "chat.completion.chunk", created: 1, model: "synthetic/model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
      `data: ${JSON.stringify({ id: "chat-stream", object: "chat.completion.chunk", created: 1, model: "synthetic/model", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
      "data: [DONE]\n\n",
    ].join("")
    globalThis.fetch = (async () => new Response(encoder.encode(frames), { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch
    const payload = { ...requestForProtocol("openai-responses"), stream: true }
    const body = encoder.encode(JSON.stringify(payload))
    const request = new Request("http://rawroute.test/v1/responses", { method: "POST", body, headers: { "content-type": "application/json" } })
    const prepared = prepareProviderRequest(body, model, "openai-responses")
    const result = await runInWorkspace(ownerWorkspace, () => proxyToProvider(request, model, prepared, "openai-responses", caller, scheduler, new GatewayRetry({ traffic: retryTraffic })))
    const streamed = await result.response.text()
    await result.streamUsage
    expect(result.response.status).toBe(200)
    expect(streamed).toContain("response.output_text.delta")
    expect(streamed).toContain("response.completed")
  })

  test("pins JSON and streamed Responses continuations to the issuing credential", async () => {
    const authorizations: Array<string | null> = []
    let requestNumber = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      authorizations.push(new Headers(init?.headers).get("authorization"))
      requestNumber++
      if (requestNumber === 1) return jsonResponse("json-response", "json-item")
      if (requestNumber === 4) {
        const frames = [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "stream-response" } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", item: { id: "stream-item" } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "stream-response", status: "completed", output: [{ id: "stream-item" }] } })}\n\n`,
        ].join("")
        return new Response(encoder.encode(frames), { headers: { "content-type": "text/event-stream" } })
      }
      return jsonResponse(`follow-up-${requestNumber}`)
    }) as unknown as typeof fetch

    const json = await invoke({ model: "synthetic/model", input: "start" })
    const jsonCredential = authorizations[0]
    await json.response.text()
    const fromJsonResponse = await invoke({ model: "synthetic/model", previous_response_id: "json-response", input: "continue" })
    const fromJsonItem = await invoke({ model: "synthetic/model", input: [{ type: "item_reference", id: "json-item" }] })
    const streamed = await invoke({ model: "synthetic/model", input: "stream-start", stream: true }, { "session-id": "stream-origin" })
    await streamed.response.text()
    await invoke({ model: "synthetic/model", input: "bind another session" }, { "session-id": "session-b" })
    await invoke({ model: "synthetic/model", input: "bind one more session" }, { "session-id": "session-c" })
    const fromStreamResponse = await invoke({ model: "synthetic/model", previous_response_id: "stream-response", input: "continue" }, { "session-id": "session-d" })
    const fromStreamItem = await invoke({ model: "synthetic/model", input: [{ type: "item_reference", id: "stream-item" }] }, { "session-id": "session-e" })

    expect([authorizations[1], authorizations[2]]).toEqual([jsonCredential, jsonCredential])
    expect(authorizations[4]).not.toBe(authorizations[3])
    expect(authorizations[5]).toBe(authorizations[3])
    expect([authorizations[6], authorizations[7]]).toEqual([authorizations[3], authorizations[3]])
    expect(fromJsonResponse.response.ok).toBe(true)
    expect(fromJsonItem.response.ok).toBe(true)
    expect(fromStreamResponse.response.ok).toBe(true)
    expect(fromStreamItem.response.ok).toBe(true)
  })

  test("fails closed for unknown, conflicting, cross-caller, and revoked continuation references", async () => {
    const authorizations: Array<string | null> = []
    let id = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      authorizations.push(new Headers(init?.headers).get("authorization"))
      return jsonResponse(`known-${++id}`, `item-${id}`)
    }) as unknown as typeof fetch

    await invoke({ model: "synthetic/model", input: "A" }, { "session-id": "session-a" })
    await invoke({ model: "synthetic/model", input: "B" }, { "session-id": "session-b" })
    const beforeInvalid = authorizations.length
    const conflicting = await invoke({ model: "synthetic/model", previous_response_id: "known-1", input: [{ type: "item_reference", id: "item-2" }] })
    const unknown = await invoke({ model: "synthetic/model", previous_response_id: "not-captured" })
    const otherCaller = await invoke({ model: "synthetic/model", previous_response_id: "known-1" }, {}, { ...caller, gatewayKeyId: "different-gateway-key" })
    expect(conflicting.response.status).toBe(400)
    expect(unknown.response.status).toBe(503)
    expect(otherCaller.response.status).toBe(503)
    expect(authorizations).toHaveLength(beforeInvalid)

    const firstKey = authorizations[0]!.replace("Bearer ", "")
    const snapshot = await runInWorkspace(ownerWorkspace, async () => {
      return getProviderCredentialRoutingSnapshot(providerId)
    })
    const issuingCredential = snapshot.apiKeys.find((credential) => credential.key === firstKey)!
    await runInWorkspace(ownerWorkspace, () => upsertProviderApiKey(providerId, { originalId: issuingCredential.id, key: "rotated-current-key" }))
    const rotated = await invoke({ model: "synthetic/model", previous_response_id: "known-1" })
    expect(rotated.response.status).toBe(503)
    expect(authorizations).toHaveLength(beforeInvalid)
    await runInWorkspace(ownerWorkspace, () => deleteProviderApiKey(providerId, issuingCredential.id))
    const revoked = await invoke({ model: "synthetic/model", previous_response_id: "known-1" })
    expect(revoked.response.status).toBe(503)
    expect(authorizations).toHaveLength(beforeInvalid)
  })

  test("fails closed when bounded continuation state evicts an older response", async () => {
    let id = 0
    globalThis.fetch = (async () => jsonResponse(`evict-${++id}`)) as unknown as typeof fetch
    await invoke({ model: "synthetic/model", input: "first" })
    for (let index = 0; index < 2_050; index++) await invoke({ model: "synthetic/model", input: "evict" })
    const beforeContinuation = id
    const evicted = await invoke({ model: "synthetic/model", previous_response_id: "evict-1" })
    expect(evicted.response.status).toBe(503)
    expect(id).toBe(beforeContinuation)
  })

  test("fails closed for a continuation after a process restart", async () => {
    globalThis.fetch = (async () => jsonResponse("captured-before-restart")) as unknown as typeof fetch
    const original = await invoke({ model: "synthetic/model", input: "before restart" })
    await original.response.text()

    const resolvedJson = JSON.stringify(resolved)
    const callerJson = JSON.stringify(caller)
    const workspaceJson = JSON.stringify(ownerWorkspace)
    const transportUrl = JSON.stringify(new URL("./transport.ts", import.meta.url).href)
    const script = `
      const { prepareProviderRequest, proxyToProvider } = await import(${transportUrl});
      const { runInWorkspace } = await import("@rawroute/platform/server/workspace-context");
      const resolved = ${resolvedJson};
      const caller = ${callerJson};
      let fetchCalls = 0;
      globalThis.fetch = async () => { fetchCalls++; return Response.json({ id: "unexpected" }); };
      const body = new TextEncoder().encode(JSON.stringify({ model: "synthetic/model", previous_response_id: "captured-before-restart", input: "continue" }));
      const request = new Request("http://rawroute.test/v1/responses", { method: "POST", body, headers: { "content-type": "application/json" } });
      const result = await runInWorkspace(${workspaceJson}, () => proxyToProvider(request, resolved, prepareProviderRequest(body, resolved, "openai-responses"), "openai-responses", caller));
      console.log(JSON.stringify({ status: result.response.status, body: await result.response.json(), fetchCalls }));
    `
    const child = spawnSync(process.execPath, ["-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "test", STORAGE_BACKEND: "memory" },
    })
    expect(child.error).toBeUndefined()
    expect(child.status, child.stderr).toBe(0)
    const output = child.stdout.trim().split("\n").at(-1)!
    expect(JSON.parse(output)).toMatchObject({
      status: 503,
      body: { error: { code: "provider_response_continuation_unavailable" } },
      fetchCalls: 0,
    })
  })

  test("does not mix continuation state across consumer workspaces", async () => {
    let calls = 0
    globalThis.fetch = (async () => jsonResponse(`scope-${++calls}`)) as unknown as typeof fetch
    await invoke({ model: "synthetic/model", input: "consumer one" })
    const wrongWorkspace = await invoke({ model: "synthetic/model", previous_response_id: "scope-1" }, {}, { ...caller, workspaceId: "another-consumer" })
    expect(wrongWorkspace.response.status).toBe(503)
    expect(calls).toBe(1)
  })

  test("allows only definite auth/rate rejection fallback and stops on ambiguous network/body failures", async () => {
    const calls: string[] = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(new Headers(init?.headers).get("authorization") || "")
      return calls.length === 1 ? Response.json({ error: { message: "bad credentials" } }, { status: 401 }) : jsonResponse("accepted")
    }) as unknown as typeof fetch
    const authFallback = await invoke({ model: "synthetic/model", input: "auth fallback" })
    expect(authFallback.response.status).toBe(200)
    expect(calls).toHaveLength(2)

    calls.length = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(new Headers(init?.headers).get("authorization") || "")
      return calls.length === 1 ? Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 }) : jsonResponse("rate-limit-fallback")
    }) as unknown as typeof fetch
    const rateFallback = await invoke({ model: "synthetic/model", input: "rate fallback" })
    expect(rateFallback.response.status).toBe(429)
    expect(calls).toHaveLength(1)

    await runInWorkspace(ownerWorkspace, async () => {
      _resetMemoryBackend()
      await setupProvider([{ name: "Single", key: "single-key", rpmLimit: 1 }])
    })
    scheduler = createProviderCredentialScheduler({ now: () => now })
    // Isolate this sub-case from the rate rejection above: a definite no-hint
    // rejection now creates a short cross-request hold in shared traffic.
    const isolatedTraffic = new RetryTraffic()
    const isolatedRetry = () => new GatewayRetry({ traffic: isolatedTraffic, now: () => now, random: () => 0 })
    let ambiguousCalls = 0
    globalThis.fetch = (async () => {
      ambiguousCalls++
      throw new Error("synthetic socket failure")
    }) as unknown as typeof fetch
    const ambiguous = await invoke({ model: "synthetic/model", input: "ambiguous" }, {}, caller, resolved, undefined, isolatedRetry())
    expect(ambiguous.response.status).toBe(502)
    expect(ambiguous.response.headers.get("x-rawroute-combo-terminal")).toBe("1")
    expect(ambiguousCalls).toBe(1)
    const next = await invoke({ model: "synthetic/model", input: "after ambiguous" }, {}, caller, resolved, undefined, isolatedRetry())
    expect(next.response.status).toBe(429)
    expect(next.response.headers.get("retry-after")).toBe("60")
    expect(ambiguousCalls).toBe(1)
  })

  test("does not retry ambiguous upstream server errors", async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return Response.json({ error: { message: "provider failed" } }, { status: 500 })
    }) as unknown as typeof fetch
    const failed = await invoke({ model: "synthetic/model", input: "server error" })
    expect(failed.response.status).toBe(500)
    expect(failed.response.headers.get("x-rawroute-combo-terminal")).toBe("1")
    expect(calls).toBe(1)
  })

  test("does not rotate a resource rejection to another credential in the same member", async () => {
    await runInWorkspace(ownerWorkspace, async () => {
      _resetMemoryBackend()
      await setupProvider([
        { name: "Account A", key: "account-a-key", accountId: "account-a" },
        { name: "Account B", key: "account-b-key", accountId: "account-b" },
      ])
    })
    scheduler = createProviderCredentialScheduler({ now: () => now })
    const calls: string[] = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization") || ""
      calls.push(authorization)
      return calls.length === 1
        ? Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429, headers: { "retry-after": "120" } })
        : jsonResponse("distinct-account-fallback")
    }) as unknown as typeof fetch
    // With a fallback member reserved (combo context), the rejection returns
    // to the gateway instead of rotating to the second account here.
    const retry = new GatewayRetry({ traffic: new RetryTraffic(), now: () => now, random: () => 0 })
    retry.reserveFallback = true
    const response = await invoke({ model: "synthetic/model", input: "account fallback" }, {}, caller, resolved, undefined, retry)
    expect(response.response.status).toBe(429)
    expect(calls).toHaveLength(1)
    expect(["Bearer account-a-key", "Bearer account-b-key"]).toContain(calls[0])
  })

  test("returns terminal originals for redirects, opaque rate limits, and invalid payloads without rotating credentials", async () => {
    const cases = [
      { status: 307, response: () => new Response(null, { status: 307, headers: { location: "https://redirect.invalid", "x-rawroute-no-dispatch": "1", "x-rawroute-quota-failure": "1", "x-rawroute-combo-member-unavailable": "1" } }) },
      { status: 429, response: () => Response.json({ error: { message: "something went wrong" } }, { status: 429 }) },
      { status: 400, response: () => Response.json({ error: { code: "invalid_request_error", message: "Invalid payload" } }, { status: 400 }) },
      { status: 502, response: () => Response.json({ error: { message: "bad gateway" } }, { status: 502 }) },
      { status: 504, response: () => Response.json({ error: { message: "gateway timeout" } }, { status: 504 }) },
    ]
    for (const entry of cases) {
      let calls = 0
      globalThis.fetch = (async () => {
        calls++
        return entry.response()
      }) as unknown as typeof fetch
      const result = await invoke({ model: "synthetic/model", input: `terminal ${entry.status}` })
      expect(result.response.status).toBe(entry.status)
      expect(result.response.headers.get("x-rawroute-combo-terminal")).toBe("1")
      expect(result.response.headers.get("x-rawroute-no-dispatch")).toBeNull()
      expect(result.response.headers.get("x-rawroute-quota-failure")).toBeNull()
      expect(result.response.headers.get("x-rawroute-combo-member-unavailable")).toBeNull()
      expect(calls).toBe(1)
    }
  })

  test("does not let body timing alone make an opaque 429 or 503 retryable", async () => {
    for (const status of [429, 503]) {
      let calls = 0
      globalThis.fetch = (async () => {
        calls++
        return Response.json({ error: { reset_after_seconds: 3_600 } }, { status })
      }) as unknown as typeof fetch
      const result = await invoke({ model: "synthetic/model", input: `timing-only-${status}` })
      expect(result.response.status).toBe(status)
      expect(result.response.headers.has("retry-after")).toBe(false)
      expect(result.response.headers.get("x-rawroute-combo-terminal")).toBe("1")
      expect(calls).toBe(1)
    }
  })

  test("honors a valid body retry hint at full value when the response header is malformed", async () => {
    const retry = new GatewayRetry({ traffic: retryTraffic, now: () => 1_000, random: () => 0 })
    const failed = spyOn(retry, "failed")
    const remembered = spyOn(retry, "rememberFailure")
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return Response.json(
        { error: { code: "rate_limit_exceeded", message: "slow down", retry_after: 42 } },
        { status: 429, headers: { "retry-after": "not-a-delay", etag: '"uncapped"' } },
      )
    }) as unknown as typeof fetch
    const result = await invoke({ model: "synthetic/model", input: "body hint" }, {}, caller, resolved, undefined, retry)
    expect(calls).toBe(1)
    expect(result.response.status).toBe(429)
    expect(result.response.headers.get("retry-after")).toBe("42")
    // Body is served unmodified at full hint value, so its validator stays valid.
    expect(result.response.headers.has("etag")).toBe(true)
    expect(await result.response.json()).toEqual({ error: { code: "rate_limit_exceeded", message: "slow down", retry_after: 42 } })
    expect(result.response.headers.get("x-rawroute-combo-terminal")).toBeNull()
    expect(failed).toHaveBeenCalledTimes(1)
    const [, failedStatus, failedHeaders, failureClass] = failed.mock.calls[0]!
    expect(failedStatus).toBe(429)
    expect(failedHeaders.get("retry-after")).toBe("42")
    expect(failureClass).toBe("rate-limit")
    expect(remembered).toHaveBeenCalledTimes(1)
    expect(remembered.mock.calls[0]![0].headers.get("retry-after")).toBe("42")
    expect(retry.previousFailure()?.headers.get("retry-after")).toBe("42")
    expect(await retry.previousFailure()?.json()).toMatchObject({ error: { retry_after: 42 } })
  })

  test("rejects malformed body retry hints on opaque failures", async () => {
    const cases: Array<{ status: number; error: Record<string, unknown> }> = [
      { status: 503, error: { message: "provider failed", retry_after: true } },
      { status: 503, error: { message: "provider failed", retry_after: [2] } },
      { status: 503, error: { message: "provider failed", retry_after: "0x1" } },
      { status: 503, error: { message: "provider failed", retry_after: { toString: "invalid" } } },
      { status: 429, error: { message: "provider failed", resets_in_seconds: "soon" } },
    ]
    for (const { status, error } of cases) {
      let calls = 0
      let clock = 1_000
      globalThis.fetch = (async () => {
        calls++
        return Response.json({ error }, { status })
      }) as unknown as typeof fetch
      const retry = new GatewayRetry({
        traffic: new RetryTraffic(),
        now: () => clock,
        random: () => 0,
        wait: async milliseconds => { clock += milliseconds },
      })
      const result = await invoke({ model: "synthetic/model", input: `opaque ${status}` }, {}, caller, resolved, undefined, retry)
      expect(calls).toBe(1)
      expect(result.response.status).toBe(status)
      expect(result.response.headers.get("retry-after")).toBeNull()
      expect(result.response.headers.get("x-rawroute-combo-terminal")).toBe("1")
    }
  })

  test("returns a safe remaining cooldown hint with no-dispatch marker across requests", async () => {
    await runInWorkspace(ownerWorkspace, async () => {
      _resetMemoryBackend()
      await setupProvider([{ name: "Cooldown", key: "cooldown-key" }])
    })
    scheduler = createProviderCredentialScheduler({ now: () => now })
    const traffic = new RetryTraffic()
    let clock = 100_000
    const makeRetry = () => new GatewayRetry({ traffic, now: () => clock, random: () => 0, wait: async ms => { clock += ms } })
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return Response.json(
        { error: { code: "rate_limit_exceeded", message: "account acct-cooldown-secret exhausted" } },
        { status: 429, headers: { "retry-after": "120" } },
      )
    }) as unknown as typeof fetch
    const first = await invoke({ model: "synthetic/model", input: "first" }, {}, caller, resolved, undefined, makeRetry())
    expect(first.response.status).toBe(429)
    expect(calls).toBe(1)
    clock += 10_000
    const second = await invoke({ model: "synthetic/model", input: "second" }, {}, caller, resolved, undefined, makeRetry())
    expect(second.response.status).toBe(429)
    expect(second.response.headers.get("retry-after")).toBe("110")
    expect(second.response.headers.get("x-rawroute-no-dispatch")).toBe("1")
    expect(await second.response.text()).not.toContain("acct-cooldown-secret")
    expect(calls).toBe(1)
  })

  test("does not rotate credentials for explicit model_not_found but keeps the response non-terminal", async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return Response.json({ error: { code: "model_not_found", message: "Model not found" } }, { status: 404 })
    }) as unknown as typeof fetch
    const result = await invoke({ model: "synthetic/model", input: "model missing" })
    expect(result.response.status).toBe(404)
    expect(result.response.headers.get("x-rawroute-combo-terminal")).toBeNull()
    expect(calls).toBe(1)
  })

  test("does not replay the same credential after a 401", async () => {
    await runInWorkspace(ownerWorkspace, async () => {
      _resetMemoryBackend()
      await setupProvider([{ name: "Only key", key: "only-key" }])
    })
    scheduler = createProviderCredentialScheduler({ now: () => now })
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return Response.json({ error: { code: "invalid_api_key", message: "Incorrect API key provided" } }, { status: 401 })
    }) as unknown as typeof fetch
    const result = await invoke({ model: "synthetic/model", input: "unauthorized" })
    expect(result.response.status).toBe(401)
    expect(result.response.headers.get("x-rawroute-combo-terminal")).toBeNull()
    expect(calls).toBe(1)
  })

  test("applies the safe dispatch policy without an explicit retry context", async () => {
    const noRetryOwner = { id: "provider-credential-no-retry-owner", storageMode: "scoped" as const }
    await runInWorkspace(noRetryOwner, async () => {
      _resetMemoryBackend()
      await setupProvider([{ name: "No retry first", key: "no-retry-first" }, { name: "No retry second", key: "no-retry-second" }])
    })
    scheduler = createProviderCredentialScheduler({ now: () => now })
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return Response.json({ error: { message: "provider failed" } }, { status: 500 })
    }) as unknown as typeof fetch
    const body = encoder.encode(JSON.stringify({ model: "synthetic/model", input: "without retry context" }))
    const request = new Request("http://rawroute.test/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    })
    const prepared = prepareProviderRequest(body, resolved, "openai-responses")
    const result = await runInWorkspace(noRetryOwner, () => proxyToProvider(request, resolved, prepared, "openai-responses", caller, scheduler))
    expect(result.response.status).toBe(500)
    expect(result.response.headers.get("x-rawroute-combo-terminal")).toBe("1")
    expect(calls).toBe(1)
  })

  test("keeps per-minute rate-limit responses separate from exhausted-quota failures", async () => {
    const transient = await normalizeRoutingFailure(Response.json({ error: { code: "rate_limit_exceeded", message: "Per-minute usage limit reached. Retry in 1 second." } }, { status: 429 }))
    expect(transient.status).toBe(429)
    expect((await transient.json()).error.code).toBe("rate_limit_exceeded")

    const exhausted = await normalizeRoutingFailure(Response.json({ error: { type: "insufficient_quota" } }, { status: 429 }))
    expect(exhausted.status).toBe(429)
    expect((await exhausted.json()).error.type).toBe("insufficient_quota")
  })

  test("pre-dispatch failure refunds RPM, while local RPM blocking keeps a computed retry and normalizes as 429", async () => {
    await runInWorkspace(ownerWorkspace, async () => {
      _resetMemoryBackend()
      await setupProvider([{ name: "Single", key: "pre-send-key", rpmLimit: 1 }])
    })
    scheduler = createProviderCredentialScheduler({ now: () => now })
    let calls = 0
    globalThis.fetch = (() => {
      calls++
      throw new TypeError("synthetic pre-dispatch rejection")
    }) as unknown as typeof fetch
    const preDispatch = await invoke({ model: "synthetic/model", input: "pre-send" })
    expect(preDispatch.response.status).toBe(503)
    expect(calls).toBe(1)
    const fresh = await runInWorkspace(ownerWorkspace, () => scheduler.acquire({
      ownerWorkspaceId: ownerWorkspace.id,
      providerId,
      credentials: resolved.upstream!.apiKeys,
    }))
    expect(fresh.ok).toBe(true)
    if (fresh.ok) fresh.cancelBeforeDispatch()

    const used = await runInWorkspace(ownerWorkspace, () => scheduler.acquire({
      ownerWorkspaceId: ownerWorkspace.id,
      providerId,
      credentials: resolved.upstream!.apiKeys,
    }))
    expect(used.ok).toBe(true)
    if (used.ok) { used.markDispatched(); used.release() }
    globalThis.fetch = (() => { calls++; return Promise.resolve(jsonResponse("should-not-send")) }) as unknown as typeof fetch
    const limited = await invoke({ model: "synthetic/model", input: "limited" })
    expect(limited.response.status).toBe(429)
    expect(limited.response.headers.get("retry-after")).toBe("60")
    expect(limited.response.headers.get("x-rawroute-combo-terminal")).toBeNull()
    expect((await normalizeRoutingFailure(limited.response.clone())).status).toBe(429)
    expect(calls).toBe(1)
  })

  test("treats a thrown markDispatched after fetch as terminal and releases the lease", async () => {
    await runInWorkspace(ownerWorkspace, async () => {
      _resetMemoryBackend()
      await setupProvider([
        { name: "First", key: "mark-failure-first", maxConcurrency: 1 },
        { name: "Second", key: "mark-failure-second", maxConcurrency: 1 },
      ])
    })
    const realScheduler = scheduler
    scheduler = {
      isAdmissible: input => realScheduler.isAdmissible(input),
      acquire: input => {
        const admission = realScheduler.acquire(input)
        if (!admission.ok) return admission
        return {
          ...admission,
          markDispatched: () => {
            admission.markDispatched()
            throw new Error("synthetic markDispatched failure")
          },
        }
      },
    }
    let calls = 0
    let upstreamAborted = false
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      calls++
      const signal = init?.signal as AbortSignal
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => {
          upstreamAborted = true
          reject(signal.reason ?? new Error("synthetic abort"))
        }, { once: true })
      })
    }) as unknown as typeof fetch
    const result = await invoke({ model: "synthetic/model", input: "mark dispatch failure" })
    expect(calls).toBe(1)
    expect(result.response.status).toBe(502)
    expect(result.response.headers.get("x-rawroute-combo-terminal")).toBe("1")
    expect((await result.response.json()).error.code).toBe("provider_request_outcome_unknown")
    expect(upstreamAborted).toBe(true)
    const credential = resolved.upstream!.apiKeys[0]!
    const reusable = await runInWorkspace(ownerWorkspace, () => realScheduler.acquire({
      ownerWorkspaceId: ownerWorkspace.id,
      providerId,
      credentials: [credential],
    }))
    expect(reusable.ok).toBe(true)
    if (reusable.ok) reusable.release()
  })

  test("maps mixed RPM and concurrency saturation to a local 503", async () => {
    await runInWorkspace(ownerWorkspace, async () => {
      _resetMemoryBackend()
      await setupProvider([
        { name: "RPM-limited", key: "rpm-limited-key", rpmLimit: 1, priority: 2 },
        { name: "Concurrency-limited", key: "concurrency-limited-key", maxConcurrency: 1, priority: 1 },
      ])
    })
    scheduler = createProviderCredentialScheduler({ now: () => now })
    const [rpmCredential, concurrencyCredential] = resolved.upstream!.apiKeys
    const rpmAttempt = scheduler.acquire({ ownerWorkspaceId: ownerWorkspace.id, providerId, credentials: [rpmCredential!] })
    expect(rpmAttempt.ok).toBe(true)
    if (rpmAttempt.ok) { rpmAttempt.markDispatched(); rpmAttempt.release() }
    const active = scheduler.acquire({ ownerWorkspaceId: ownerWorkspace.id, providerId, credentials: [concurrencyCredential!] })
    expect(active.ok).toBe(true)
    if (!active.ok) throw new Error("Expected to hold the synthetic concurrency lease.")
    active.markDispatched()

    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls++
      return jsonResponse("must-not-dispatch")
    }) as unknown as typeof fetch
    try {
      const response = await invoke({ model: "synthetic/model", input: "mixed capacity" })
      expect(response.response.status).toBe(503)
      expect(response.response.headers.get("retry-after")).toBeNull()
      expect((await response.response.json()).error.code).toBe("provider_credential_concurrency_limit")
      expect(fetchCalls).toBe(0)
    } finally {
      active.release()
    }
  })

  test("charges the prepared request estimate and reports TPM-only admission as a 429", async () => {
    const payload = requestForProtocol("openai-responses")
    const body = encoder.encode(JSON.stringify(payload))
    const prepared = prepareProviderRequest(body, resolved, "openai-responses")
    const estimatedTokens = Math.max(1, Math.ceil(prepared.body.byteLength / 3))
    const [firstCredential, secondCredential] = resolved.upstream!.apiKeys
    const credential = await runInWorkspace(ownerWorkspace, async () => {
      const limited = await upsertProviderApiKey(providerId, {
        originalId: firstCredential!.id,
        tokensPerMinute: estimatedTokens * 2 - 1,
      })
      await upsertProviderApiKey(providerId, { originalId: secondCredential!.id, enabled: false })
      return limited
    })
    const model: ResolvedGatewayModel = {
      ...resolved,
      upstream: { ...resolved.upstream!, apiKeys: [credential] },
    }
    scheduler = createProviderCredentialScheduler({ now: () => now })
    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls++
      return jsonResponse("one-token-window-dispatch")
    }) as unknown as typeof fetch

    const first = await invoke(payload, {}, caller, model)
    expect(first.response.status).toBe(200)
    const second = await invoke(payload, {}, caller, model)
    expect(second.response.status).toBe(429)
    expect(second.response.headers.get("retry-after")).toBe("60")
    expect((await normalizeRoutingFailure(second.response.clone())).status).toBe(429)
    await expect(second.response.json()).resolves.toEqual({ error: {
      code: "provider_credential_tpm_limit",
      message: "Provider token limit reached. Retry after the current window expires.",
    } })
    expect(fetchCalls).toBe(1)
  })

  test("does not invent Retry-After for an oversized TPM estimate", async () => {
    const payload = requestForProtocol("openai-responses")
    const body = encoder.encode(JSON.stringify(payload))
    const prepared = prepareProviderRequest(body, resolved, "openai-responses")
    const estimatedTokens = Math.max(1, Math.ceil(prepared.body.byteLength / 3))
    const credentials = await runInWorkspace(ownerWorkspace, async () => Promise.all(resolved.upstream!.apiKeys.map(original =>
      upsertProviderApiKey(providerId, { originalId: original.id, tokensPerMinute: estimatedTokens - 1 }))))
    const model: ResolvedGatewayModel = { ...resolved, upstream: { ...resolved.upstream!, apiKeys: credentials } }
    scheduler = createProviderCredentialScheduler({ now: () => now })
    globalThis.fetch = (async () => { throw new Error("oversized TPM request must not dispatch") }) as unknown as typeof fetch

    const limited = await invoke(payload, {}, caller, model)
    expect(limited.response.status).toBe(429)
    expect(limited.response.headers.has("retry-after")).toBe(false)
    expect((await limited.response.json()).error.code).toBe("provider_credential_tpm_limit")
  })

  test("persists TPM limits through the SQLite provider credential document", async () => {
    await closeLocalDatabase()
    Object.assign(process.env, { STORAGE_BACKEND: "sqlite", SQLITE_PATH: ":memory:" })
    _resetMemoryBackend()
    await runInWorkspace(ownerWorkspace, () => setupProvider([{ name: "SQLite TPM", key: "sqlite-tpm-key" }]))
    const payload = requestForProtocol("openai-responses")
    const body = encoder.encode(JSON.stringify(payload))
    const prepared = prepareProviderRequest(body, resolved, "openai-responses")
    const estimatedTokens = Math.max(1, Math.ceil(prepared.body.byteLength / 3))
    const original = resolved.upstream!.apiKeys[0]!
    const credential = await runInWorkspace(ownerWorkspace, () => upsertProviderApiKey(providerId, {
      originalId: original.id,
      tokensPerMinute: estimatedTokens * 2 - 1,
    }))
    const snapshot = await runInWorkspace(ownerWorkspace, () => getProviderCredentialRoutingSnapshot(providerId))
    expect(snapshot.apiKeys[0]?.tokensPerMinute).toBe(estimatedTokens * 2 - 1)
    const model: ResolvedGatewayModel = { ...resolved, upstream: { ...resolved.upstream!, apiKeys: [credential] } }
    scheduler = createProviderCredentialScheduler({ now: () => now })
    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls++
      return jsonResponse("sqlite-tpm-dispatch")
    }) as unknown as typeof fetch

    expect((await invoke(payload, {}, caller, model)).response.status).toBe(200)
    const limited = await invoke(payload, {}, caller, model)
    expect(limited.response.status).toBe(429)
    expect((await limited.response.json()).error.code).toBe("provider_credential_tpm_limit")
    expect(fetchCalls).toBe(1)
  })

  test("skips an account while another request holds its expired-scope probe lease", async () => {
    await runInWorkspace(ownerWorkspace, async () => {
      _resetMemoryBackend()
      await setupProvider([
        { name: "Account A", key: "probe-account-a", accountId: "account-a" },
        { name: "Account B", key: "probe-account-b", accountId: "account-b" },
      ])
    })
    scheduler = createProviderCredentialScheduler({ now: () => now })
    const first = resolved.upstream!.apiKeys[0]!
    const probeTarget = {
      owner: ownerWorkspace.id,
      provider: providerId,
      model: resolved.upstreamModel,
      credential: first.id,
      accountId: first.accountId,
      endpoint: resolved.upstream!.baseUrl,
    }
    const failedRequest = new GatewayRetry({ traffic: retryTraffic, now: () => now })
    const key = failedRequest.key(probeTarget.owner, probeTarget.provider, probeTarget.model, probeTarget.credential, {
      accountId: probeTarget.accountId,
      endpoint: probeTarget.endpoint,
    })
    failedRequest.dispatched(key)
    expect(failedRequest.failed(key, 429, new Headers({ "retry-after": "1" }), "rate-limit")).toBe(true)
    now = 1_000
    const probe = retryTraffic.tryClaimProbe(probeTarget, "rate-limit", now)
    expect(probe).toBeDefined()
    const authorizations: string[] = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      authorizations.push(new Headers(init?.headers).get("authorization") || "")
      return jsonResponse("independent-account")
    }) as unknown as typeof fetch

    try {
      const result = await invoke(
        requestForProtocol("openai-responses"),
        {},
        caller,
        resolved,
        undefined,
        new GatewayRetry({ traffic: retryTraffic, now: () => now }),
      )
      expect(result.response.status).toBe(200)
      expect(authorizations).toEqual(["Bearer probe-account-b"])
    } finally {
      if (probe) retryTraffic.releaseProbe(probe)
    }
  })

  test("holds concurrency through stream EOF and releases on cancellation", async () => {
    await runInWorkspace(ownerWorkspace, async () => {
      await setupProvider([{ name: "Single", key: "stream-key", maxConcurrency: 1 }])
    })
    scheduler = createProviderCredentialScheduler({ now: () => now })
    let sourceController: ReadableStreamDefaultController<Uint8Array> | undefined
    let calls = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls++
      const source = new ReadableStream<Uint8Array>({
        start(controller) { sourceController = controller },
      })
      const signal = init?.signal
      signal?.addEventListener("abort", () => {
        try { sourceController?.error(signal.reason) } catch {}
      }, { once: true })
      return new Response(source, { headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch

    const stream = await invoke({ model: "synthetic/model", input: "stream", stream: true })
    const blocked = await invoke({ model: "synthetic/model", input: "over capacity" })
    expect(blocked.response.status).toBe(503)
    expect(calls).toBe(1)
    const credential = resolved.upstream!.apiKeys[0]!
    await runInWorkspace(ownerWorkspace, () => upsertProviderApiKey(providerId, { originalId: credential.id, enabled: false }))
    const disabled = await invoke({ model: "synthetic/model", input: "after disable" })
    expect(disabled.response.status).toBe(503)
    expect(JSON.parse(await disabled.response.text()).error.code).toBe("provider_credentials_unavailable")
    await runInWorkspace(ownerWorkspace, () => upsertProviderApiKey(providerId, { originalId: credential.id, enabled: true }))
    const stillBusy = await invoke({ model: "synthetic/model", input: "after enable" })
    expect(stillBusy.response.status).toBe(503)
    expect(JSON.parse(await stillBusy.response.text()).error.code).toBe("provider_credential_concurrency_limit")
    expect(calls).toBe(1)
    sourceController!.enqueue(encoder.encode(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "stream-done", status: "completed" } })}\n\n`))
    sourceController!.close()
    await stream.response.text()
    await stream.streamUsage

    const afterEof = await invoke({ model: "synthetic/model", input: "after EOF" })
    expect(afterEof.response.status).toBe(200)
    expect(calls).toBe(2)
    await runInWorkspace(ownerWorkspace, () => deleteProviderApiKey(providerId, credential.id))
    const afterDelete = await invoke({ model: "synthetic/model", input: "after delete" })
    expect(afterDelete.response.status).toBe(503)
    expect(calls).toBe(2)
    await afterEof.response.body?.cancel().catch(() => undefined)
    await afterEof.streamUsage
    const releasedDeletedCredential = await runInWorkspace(ownerWorkspace, () => scheduler.acquire({
      ownerWorkspaceId: ownerWorkspace.id,
      providerId,
      credentials: [credential],
    }))
    expect(releasedDeletedCredential.ok).toBe(true)
    if (releasedDeletedCredential.ok) releasedDeletedCredential.release()
    const replacement = await runInWorkspace(ownerWorkspace, () => upsertProviderApiKey(providerId, { name: "Replacement", key: "replacement-stream-key", maxConcurrency: 1, enabled: true }))
    resolved = { ...resolved, upstream: { ...resolved.upstream!, apiKeys: [...resolved.upstream!.apiKeys, replacement] } }
    const afterCancel = await invoke({ model: "synthetic/model", input: "after cancel" })
    expect(afterCancel.response.status).toBe(200)
    expect(calls).toBe(3)

    await runInWorkspace(ownerWorkspace, () => deleteProvider(providerId))
    const blockedByDeletedProvider = await invoke({ model: "synthetic/model", input: "provider deleted while active" })
    expect(blockedByDeletedProvider.response.status).toBe(503)
    expect(JSON.parse(await blockedByDeletedProvider.response.text()).error.code).toBe("provider_configuration_changed")
    expect(calls).toBe(3)
    expect(scheduler.acquire({ ownerWorkspaceId: ownerWorkspace.id, providerId, credentials: [replacement] })).toEqual({
      ok: false,
      reason: "concurrency_limit",
    })

    await afterCancel.response.body?.cancel().catch(() => undefined)
    await afterCancel.streamUsage
    const releasedDeletedProvider = scheduler.acquire({ ownerWorkspaceId: ownerWorkspace.id, providerId, credentials: [replacement] })
    expect(releasedDeletedProvider.ok).toBe(true)
    if (releasedDeletedProvider.ok) releasedDeletedProvider.release()
  })

  test("does not retry when a sent response body errors", async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "partial-response" } })}\n\n`))
          controller.error(new Error("synthetic body failure"))
        },
      })
      return new Response(source, { headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    const response = await invoke({ model: "synthetic/model", input: "body failure", stream: true })
    await expect(response.response.text()).rejects.toThrow("synthetic body failure")
    await response.streamUsage
    expect(calls).toBe(1)
  })

  test("client aborts terminate upstream streams and release their lease", async () => {
    await runInWorkspace(ownerWorkspace, async () => {
      _resetMemoryBackend()
      await setupProvider([{ name: "Single abort key", key: "single-abort-key", maxConcurrency: 1 }])
    })
    scheduler = createProviderCredentialScheduler({ now: () => now })
    let upstreamAborted = false
    let fetchCalls = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls++
      const signal = init?.signal as AbortSignal
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener("abort", () => {
            upstreamAborted = true
            try { controller.error(signal.reason) } catch {}
          }, { once: true })
        },
      })
      return new Response(source, { headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    const requestAbort = new AbortController()
    const result = await invoke({ model: "synthetic/model", input: "abort", stream: true }, {}, caller, resolved, requestAbort.signal)
    const credential = resolved.upstream!.apiKeys[0]!
    const blocked = await invoke({ model: "synthetic/model", input: "still active" })
    expect(blocked.response.status).toBe(503)
    expect(fetchCalls).toBe(1)
    const readResult = result.response.text().then(() => undefined, (error: unknown) => error)
    requestAbort.abort(new Error("Synthetic client disconnected."))
    expect(await readResult).toBeInstanceOf(Error)
    await result.streamUsage
    expect(upstreamAborted).toBe(true)
    const reusable = await runInWorkspace(ownerWorkspace, () => scheduler.acquire({
      ownerWorkspaceId: ownerWorkspace.id,
      providerId,
      credentials: [credential],
    }))
    expect(reusable.ok).toBe(true)
    if (reusable.ok) reusable.release()
  })

  test("stream watchdog releases concurrency even when upstream cancellation stalls", async () => {
    await runInWorkspace(ownerWorkspace, async () => {
      _resetMemoryBackend()
      await setupProvider([{ name: "Single watchdog key", key: "single-watchdog-key", maxConcurrency: 1 }])
    })
    scheduler = createProviderCredentialScheduler({ now: () => now })
    const credential = resolved.upstream!.apiKeys[0]!
    let upstreamAborted = false
    let upstreamCancelled = false
    let fetchCalls = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls++
      const signal = init?.signal as AbortSignal
      const source = new ReadableStream<Uint8Array>({
        start() { signal.addEventListener("abort", () => { upstreamAborted = true }, { once: true }) },
        cancel() {
          upstreamCancelled = true
          return new Promise<void>(() => {})
        },
      })
      return new Response(source, { headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    jest.useFakeTimers()
    try {
      const result = await invoke({ model: "synthetic/model", input: "watchdog", stream: true })
      const blocked = await invoke({ model: "synthetic/model", input: "watchdog lease active" })
      expect(blocked.response.status).toBe(503)
      expect(fetchCalls).toBe(1)
      const readResult = result.response.text().then(() => undefined, (error: unknown) => error)
      jest.advanceTimersByTime(299_000)
      for (let index = 0; index < 12; index++) await Promise.resolve()
      expect(await readResult).toBeInstanceOf(Error)
      await result.streamUsage
      expect(upstreamAborted).toBe(true)
      expect(upstreamCancelled).toBe(true)
      const reusable = await runInWorkspace(ownerWorkspace, () => scheduler.acquire({
        ownerWorkspaceId: ownerWorkspace.id,
        providerId,
        credentials: [credential],
      }))
      expect(reusable.ok).toBe(true)
      if (reusable.ok) reusable.release()
    } finally {
      jest.useRealTimers()
    }
  })
})
