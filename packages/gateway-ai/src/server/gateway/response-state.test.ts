import { afterEach, beforeEach, expect, test } from "bun:test"
import { DEFAULT_WORKSPACE_ID } from "@rawroute/platform/contracts/workspace"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { configurePlatformServer, resetWorkspacesForTests } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { resetAnalyticsForTests } from "../analytics"
import { _resetMemoryBackend, upsertCombo, upsertModel, upsertProvider, upsertProviderApiKey } from "../store"
import { resumeGatewayExecutions } from "./admission"
import { proxyGatewayRequestInWorkspace, setGatewayRetryOptionsForTests } from "./gateway"
import { ResponseStateCache } from "./response-state"

const originalFetch = globalThis.fetch
const workspace = { id: DEFAULT_WORKSPACE_ID, storageMode: "scoped" as const }
const encoder = new TextEncoder()
const inputItem = { role: "user", content: [{ type: "input_text", text: "Print a diagnostic." }] }
const toolCall = { type: "function_call", id: "fc_probe", call_id: "call_probe", name: "bash", status: "completed", arguments: '{"command":"printf rawroute-probe"}' }
const toolResult = { type: "function_call_output", call_id: "call_probe", output: "rawroute-probe" }
const tool = { type: "function", name: "bash", description: "Diagnostic tool declaration", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }
const terminal = { id: "resp_upstream", object: "response", status: "completed", output: [toolCall], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } }

async function setup(protocol: "openai-chat" | "openai-responses", suffix: string = protocol) {
  return runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({ name: suffix, prefix: suffix, baseUrl: `https://${suffix}.synthetic.invalid/v1`, protocol, authType: "bearer", headers: {}, enabled: true })
    await upsertProviderApiKey(provider.id, { name: suffix, key: "synthetic-credential", enabled: true })
    const model = await upsertModel(provider.id, { gatewayModelId: `${suffix}/model`, name: suffix, upstreamModel: `${suffix}/model`, enabled: true })
    return { provider, model, name: `${suffix}/model` }
  })
}

function send(body: Record<string, unknown>, key = "synthetic-key", owner = workspace) {
  return runInWorkspace(owner, () => proxyGatewayRequestInWorkspace(new Request("http://rawroute.test/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), "/v1/responses", { id: key }))
}

function nativeEvent(type: string, data: Record<string, unknown>) {
  return `event: ${type}\r\ndata: ${JSON.stringify({ type, ...data })}\r\n\r\n`
}
function sse(body: string, fragment = 13) {
  const bytes = encoder.encode(body)
  let cursor = 0
  return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
    if (cursor >= bytes.length) return controller.close()
    controller.enqueue(bytes.slice(cursor, cursor += fragment))
  } }), { headers: { "content-type": "text/event-stream", etag: '"stale"' } })
}
function parseEvents(body: string) {
  return body.split(/\r?\n/).filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)))
}
function textResponse() {
  return Response.json({ ...terminal, output: [{ type: "message", id: "msg_probe", status: "completed", role: "assistant", content: [{ type: "output_text", text: "rawroute-probe", annotations: [] }] }] })
}

beforeEach(async () => {
  await closeLocalDatabase()
  Object.assign(process.env, { NODE_ENV: "test", STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  _resetMemoryBackend()
  resetAnalyticsForTests()
  configurePlatformServer({ identity: { initialize: () => {}, changed: () => {} }, participants: [] })
  await resetWorkspacesForTests()
  resumeGatewayExecutions()
  let now = 0
  setGatewayRetryOptionsForTests({ now: () => now, random: () => 0, wait: async ms => { now += ms } })
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  setGatewayRetryOptionsForTests()
  await closeLocalDatabase()
  await resetWorkspacesForTests()
  _resetMemoryBackend()
})

test("native Responses retains completed JSON, branches, and never enables upstream store", async () => {
  const { name } = await setup("openai-responses")
  const upstream: Record<string, unknown>[] = []
  globalThis.fetch = (async (_url, init) => {
    upstream.push(JSON.parse(String(init?.body)))
    return upstream.length === 1 ? Response.json(terminal) : textResponse()
  }) as typeof fetch
  const first = await send({ model: name, input: [inputItem], tools: [tool], store: true })
  const saved = await first.json()
  expect(saved.id).toMatch(/^resp_rr_/)
  expect(saved.output).toEqual([toolCall])
  expect(saved.store).toBe(true)
  expect(first.headers.get("cache-control")).toBe("no-store")
  for (const result of [toolResult, { ...toolResult, output: "branch" }]) {
    const response = await send({ model: name, input: [result], previous_response_id: saved.id, store: true })
    expect(response.status).toBe(200)
    const output = await response.json()
    expect(output.id).not.toBe(saved.id)
    expect(output.previous_response_id).toBe(saved.id)
    expect(upstream.at(-1)?.input).toEqual([inputItem, toolCall, result])
  }
  expect(new Set(upstream.map(item => item.store))).toEqual(new Set([false]))
  expect(upstream.every(item => !("previous_response_id" in item))).toBe(true)
  for (const [model, key, owner] of [[name, "foreign-key", workspace], ["other-model", "synthetic-key", workspace], [name, "synthetic-key", { ...workspace, id: "other-workspace" }]] as const) {
    const missing = await send({ model, previous_response_id: saved.id, store: true }, key, owner)
    expect(missing.status).toBe(404)
    expect((await missing.json()).error).toMatchObject({ code: "previous_response_not_found", param: "previous_response_id" })
  }
  expect(upstream).toHaveLength(3)
})

test("GPT-shaped native stream preserves dynamic system/tools and opaque reasoning IDs across replay", async () => {
  const { name } = await setup("openai-responses")
  const bodies: Record<string, unknown>[] = []
  const developer = { role: "developer", content: "Initial system instruction" }
  const initialTools = { type: "additional_tools", role: "developer", tools: [tool] }
  const update = { role: "developer", content: "Follow-up system instruction" }
  const newTools = { type: "additional_tools", role: "developer", tools: [{ ...tool, name: "second_tool" }] }
  const config = { type: "configuration_update", reasoning: { effort: "low" } }
  const reasoning = { type: "reasoning", id: "rs_probe", summary: [{ type: "summary_text", text: "Plan a diagnostic." }], encrypted_content: "opaque-test-ciphertext" }
  const completed = { ...terminal, output: [reasoning, toolCall] }
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    if (bodies.length > 1) return textResponse()
    return sse(nativeEvent("response.created", { response: { ...terminal, status: "in_progress", output: [] } }) +
      nativeEvent("response.output_item.added", { response_id: terminal.id, output_index: 0, item: { ...reasoning, summary: [] } }) +
      nativeEvent("response.output_item.done", { response_id: terminal.id, output_index: 0, item: { ...reasoning, encrypted_content: undefined } }) +
      nativeEvent("response.output_item.added", { response_id: terminal.id, output_index: 1, item: { ...toolCall, status: "in_progress" } }) +
      nativeEvent("response.output_item.done", { response_id: terminal.id, output_index: 1, item: toolCall }) +
      nativeEvent("response.completed", { response: completed }) + "data: [DONE]\r\n\r\n")
  }) as typeof fetch
  const firstInput = [developer, initialTools, inputItem]
  const stream = await send({ model: name, input: firstInput, include: ["reasoning.encrypted_content"], store: true, stream: true })
  const events = parseEvents(await stream.text())
  const id = events[0].response.id
  expect(id).toMatch(/^resp_rr_/)
  expect(events.slice(1, 5).every(event => event.response_id === id)).toBe(true)
  expect(events[4].item).toEqual(toolCall)
  expect(events[5].response).toMatchObject({ id, store: true, status: "completed", output: [reasoning, toolCall] })
  expect(stream.headers.get("etag")).toBeNull()
  const next = await send({ model: name, input: [toolResult, update, newTools, config], previous_response_id: id, store: false })
  expect(next.status).toBe(200)
  expect(await next.json()).toMatchObject({ id: expect.stringMatching(/^resp_rr_/), store: false })
  expect(bodies[0]).toMatchObject({ input: firstInput, include: ["reasoning.encrypted_content"], store: false })
  expect(bodies[1].input).toEqual([...firstInput, reasoning, toolCall, toolResult, update, newTools, config])
})

test("Responses-to-Chat converts the replayed tool call and Pi-shaped output across SSE and JSON", async () => {
  const { name } = await setup("openai-chat")
  const bodies: Record<string, unknown>[] = []
  const urls: string[] = []
  globalThis.fetch = (async (url, init) => {
    urls.push(String(url))
    bodies.push(JSON.parse(String(init?.body)))
    const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) => `data: ${JSON.stringify({ id: "chatcmpl_probe", model: "chat", created: 1, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    if (bodies.length === 1) return sse(chunk({ role: "assistant", reasoning_content: "Plan a diagnostic." }) + chunk({ tool_calls: [{ index: 0, type: "function", id: "call_probe", function: { name: "bash", arguments: toolCall.arguments } }] }) + chunk({}, "tool_calls") + "data: [DONE]\n\n")
    return Response.json({ id: "chatcmpl_probe", model: "chat", created: 2, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "rawroute-probe" }, finish_reason: "stop" }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } })
  }) as typeof fetch
  const stream = await send({ model: name, input: [inputItem], tools: [tool], store: true, stream: true, include: ["reasoning.encrypted_content"], tool_choice: { type: "function", name: "bash" } })
  const events = parseEvents(await stream.text())
  const id = events.find(event => event.type === "response.created").response.id
  const done = events.find(event => event.type === "response.output_item.done" && event.item.type === "function_call")
  expect(done.item.call_id).toBe(toolResult.call_id)
  const output = events.find(event => event.type === "response.completed").response
  expect(output).toMatchObject({ id, store: true, status: "completed", output: [{ type: "reasoning" }, { type: "function_call", call_id: toolResult.call_id }] })
  const next = await send({ model: name, input: [toolResult], previous_response_id: id, store: true, tools: [tool], tool_choice: "none" })
  expect(next.status).toBe(200)
  expect((await next.json()).previous_response_id).toBe(id)
  expect(urls.every(url => url.endsWith("/chat/completions"))).toBe(true)
  expect(bodies[1]).toMatchObject({ store: false, messages: [
    { role: "user" }, { role: "assistant", reasoning_content: "Plan a diagnostic.", tool_calls: [{ type: "function", id: "call_probe", function: { name: "bash", arguments: toolCall.arguments } }] },
    { role: "tool", tool_call_id: "call_probe", content: "rawroute-probe" },
  ] })
})

test("incomplete, malformed, and unclosed tool SSE streams never become replayable", async () => {
  const { name } = await setup("openai-responses")
  const created = nativeEvent("response.created", { response: { ...terminal, status: "in_progress", output: [] } })
  const completed = nativeEvent("response.completed", { response: terminal })
  for (const tail of [
    "data: [DONE]\n\n",
    nativeEvent("response.incomplete", { response: { ...terminal, status: "incomplete" } }),
    "data: {invalid}\n\n" + completed,
    nativeEvent("response.output_item.added", { item: toolCall }) + completed,
    completed.trimEnd(),
    completed + nativeEvent("error", { message: "connection failed" }),
    completed + nativeEvent("response.in_progress", { response: terminal }),
  ]) {
    let dispatched = 0
    globalThis.fetch = Object.assign(async () => { dispatched++; return sse(created + tail) }, { preconnect: originalFetch.preconnect })
    const stream = await send({ model: name, input: [inputItem], store: true, stream: true })
    const text = await stream.text()
    const id = JSON.parse(text.split(/\r?\n/)[1].slice(6)).response.id
    const completion = text.split(/\r?\n/).find(line => line.startsWith('data: {"type":"response.completed"'))
    if (completion && !tail.endsWith(completed.trimEnd())) expect(JSON.parse(completion.slice(6)).response.store).toBe(false)
    const denied = await send({ model: name, input: [toolResult], store: true, previous_response_id: id })
    expect(denied.status).toBe(404)
    expect(dispatched).toBe(1)
  }
})

test("combo state stays on the resolved member and does not dispatch when the route changes", async () => {
  const first = await setup("openai-responses", "first")
  const second = await setup("openai-responses", "second")
  const name = "response-state-combo"
  let originalId: string | undefined
  async function configure(members: string[]) {
    originalId = (await runInWorkspace(workspace, () => upsertCombo({ originalId, combo: name, name, members: members.map(modelId => ({ modelId })) }))).id
  }
  await configure([first.name, second.name])
  const urls: string[] = []
  globalThis.fetch = (async url => {
    urls.push(String(url))
    if (String(url).includes("first.synthetic")) return Response.json({ error: { message: "Unavailable" } }, { status: 503 })
    return textResponse()
  }) as typeof fetch
  const response = await send({ model: name, input: "test", store: true })
  expect(response.status).toBe(200)
  const saved = (await response.json()).id
  expect(urls).toHaveLength(2)
  const next = await send({ model: name, input: "next", store: true, previous_response_id: saved })
  expect(next.status).toBe(200)
  expect(urls.at(-1)).toContain("second.synthetic.invalid")
  expect(urls).toHaveLength(3)
  await configure([first.name])
  const denied = await send({ model: name, input: "next", store: true, previous_response_id: saved })
  expect(denied.status).toBe(404)
  expect(urls).toHaveLength(3)
})

test("oversize replay stays lossless and falls back to stateless, and legacy requests stay untouched", async () => {
  const { name } = await setup("openai-responses")
  const bodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return textResponse()
  }) as typeof fetch
  for (const store of [false, undefined] as const) {
    const plain = await send({ model: name, input: "legacy", store })
    expect((await plain.json()).id).toBe(terminal.id)
    expect(bodies.at(-1)).toMatchObject({ input: "legacy" })
    expect(bodies.at(-1)?.store).toBe(store)
  }
  const saved = await (await send({ model: name, input: "initial", store: true })).json()
  const large = "x".repeat(2 * 1024 * 1024)
  const full = await send({ model: name, input: large, store: true })
  expect(full.status).toBe(200)
  expect(await full.json()).toMatchObject({ id: expect.stringMatching(/^resp_rr_/), store: false })
  expect(bodies.at(-1)).toMatchObject({ input: [{ role: "user", content: large }], store: false })
  const delta = await send({ model: name, input: large, store: true, previous_response_id: saved.id })
  expect(delta.status).toBe(200)
  expect(await delta.json()).toMatchObject({ id: expect.stringMatching(/^resp_rr_/), store: false })
  expect(bodies.at(-1)).toMatchObject({ store: false, input: [{ content: "initial" }, { type: "message" }, { content: large }] })
  expect(bodies.at(-1)).not.toHaveProperty("previous_response_id")
})

test("managed Chat replay restores custom tools without changing the legacy path", async () => {
  const { name } = await setup("openai-chat")
  const bodies: Record<string, unknown>[] = []
  const custom = { id: "custom_call", type: "custom", custom: { name: "diagnostic", input: "test input" } }
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    if (bodies.length === 1) {
      const chunk = (delta: Record<string, unknown>, finish_reason: string | null) => `data: ${JSON.stringify({ id: "chatcmpl_custom", model: "chat", created: 2, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      return sse(chunk({ tool_calls: [{ ...custom, index: 0 }] }, null) + chunk({}, "tool_calls") + "data: [DONE]\n\n")
    }
    return Response.json({ id: "chatcmpl_custom", model: "chat", created: 2, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } })
  }) as typeof fetch
  const first = await send({ model: name, store: true, stream: true, input: "call a tool", tools: [{ type: "custom", name: "diagnostic" }] })
  const saved = parseEvents(await first.text()).find(event => event.type === "response.completed").response
  expect(saved.store).toBe(true)
  expect(saved.output[0]).toMatchObject({ type: "custom_tool_call", call_id: custom.id, input: custom.custom.input })
  const result = { type: "custom_tool_call_output", call_id: custom.id, output: "result" }
  const second = await send({ model: name, input: [result], previous_response_id: saved.id })
  expect(second.status).toBe(200)
  expect(bodies[1].messages).toMatchObject([{ role: "user" }, { role: "assistant", tool_calls: [custom] }, { role: "tool", tool_call_id: custom.id, content: "result" }])
  const plain = await send({ model: name, input: [saved.output[0], result] })
  expect(plain.status).toBe(200)
  expect(bodies[2].messages).toMatchObject([{ role: "tool", tool_call_id: custom.id, content: "result" }])
})

test("branched history counts UTF-8, escapes and array separators exactly at the turn limit", () => {
  const cache = new ResponseStateCache()
  const scope = { workspaceId: "workspace", keyId: "key", model: "model" }
  function turn(input: unknown[], output: unknown[], previous_response_id?: string) {
    const payload = { store: true, input, previous_response_id }
    const state = cache.resolve(payload, scope)
    if (!state || state instanceof Response) throw new Error("Expected gateway state")
    const prepared = cache.prepare(state, "route", payload)
    if (prepared instanceof Response) throw new Error("Expected provider input")
    const raw = encoder.encode(JSON.stringify({ ...terminal, output }))
    return JSON.parse(new TextDecoder().decode(prepared.output.json(raw)))
  }
  const first = { role: "user", content: '🧪\n"' }
  const overhead = encoder.encode(JSON.stringify([first, toolResult, toolCall])).byteLength
  first.content += "x".repeat(2 * 1024 * 1024 - overhead)
  const parent = turn([first], [])
  const exact = turn([toolResult], [toolCall], parent.id)
  expect(exact.store).toBe(true)
  expect(turn([], [], exact.id).store).toBe(true)
  expect(turn([{ ...toolResult, output: toolResult.output + "x" }], [toolCall], parent.id).store).toBe(false)
  expect(turn([toolResult], [{ ...toolCall, name: toolCall.name + "x" }], parent.id).store).toBe(false)
})

test("expiration and route scope fail before replay, absent store preserves native passthrough", () => {
  let now = 0
  const cache = new ResponseStateCache(() => now, 100)
  const scope = { workspaceId: "workspace", keyId: "key", model: "model" }
  expect(cache.resolve({ previous_response_id: "native_response" }, scope)).toBeUndefined()
  const state = cache.resolve({ store: true }, scope)
  if (!state || state instanceof Response) throw new Error("Expected gateway state")
  const capture = cache.prepare(state, "scope", { input: "hi" })
  if (capture instanceof Response) throw new Error("Expected provider input")
  const id = JSON.parse(new TextDecoder().decode(capture.output!.json(encoder.encode(JSON.stringify(terminal))))).id
  const known = cache.resolve({ previous_response_id: id }, scope)
  if (!known || known instanceof Response) throw new Error("Expected continuation")
  expect(cache.prepare(known, "changed", {})).toBeInstanceOf(Response)
  now += 100
  const expired = cache.resolve({ previous_response_id: id }, scope)
  expect(expired).toBeInstanceOf(Response)
  expect((expired as Response).status).toBe(404)
})

test("stores a CR-only terminal event at EOF", async () => {
  const cache = new ResponseStateCache()
  const scope = { workspaceId: "workspace", keyId: "key", model: "model" }
  const state = cache.resolve({ store: true }, scope)
  if (!state || state instanceof Response) throw new Error("Expected state")
  const prepared = cache.prepare(state, "route", { input: "hi" })
  if (prepared instanceof Response) throw new Error("Expected provider input")
  const body = `event: response.completed\rdata: ${JSON.stringify({ type: "response.completed", response: terminal })}\r\r`
  const output = await new Response(prepared.output!.stream(sse(body, 1).body!)).text()
  const event = JSON.parse(output.split("data: ")[1])
  expect(event.response.store).toBe(true)
  expect(cache.resolve({ previous_response_id: event.response.id }, scope)).not.toBeInstanceOf(Response)
})
