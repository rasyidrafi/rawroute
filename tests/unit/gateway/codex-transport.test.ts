import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import { closeLocalCache } from "@rawroute/platform/server/local-cache"
import { DEFAULT_WORKSPACE_ID } from "@rawroute/platform/contracts/workspace"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { _resetMemoryBackend, listProviderApiKeys, upsertProvider } from "../../../packages/gateway-ai/src/server/store"
import { registerCodexCredential } from "../../../packages/gateway-ai/src/server/codex-credentials"
import { setCodexOAuthFetchForTests } from "../../../packages/gateway-ai/src/server/codex/login"
import { hasNativeContinuationReferences, prepareProviderRequest, proxyToProvider } from "../../../packages/gateway-ai/src/server/gateway/transport"
import type { ResolvedGatewayModel } from "../../../packages/gateway-ai/src/server/gateway/model-resolution"
import { GatewayRetry } from "../../../packages/gateway-ai/src/server/gateway/retry"
import { RetryTraffic } from "../../../packages/gateway-ai/src/server/gateway/retry-traffic"

const workspace = { id: DEFAULT_WORKSPACE_ID, storageMode: "scoped" as const }
let originalFetch: typeof fetch
let providerId = ""

test("recognizes native Responses continuation references without scanning arbitrary IDs", () => {
  expect(hasNativeContinuationReferences({ previous_response_id: "response-1" }, "openai-responses")).toBe(true)
  expect(hasNativeContinuationReferences({ conversation: "conv_x", input: "next" }, "openai-responses")).toBe(true)
  expect(hasNativeContinuationReferences({ conversation: "", input: "next" }, "openai-responses")).toBe(false)
  expect(hasNativeContinuationReferences({ input: [{ type: "item_reference", id: "item-1" }] }, "openai-responses")).toBe(true)
  expect(hasNativeContinuationReferences({ input: [{ type: "message", id: "ordinary-item" }] }, "openai-responses")).toBe(false)
  expect(hasNativeContinuationReferences({ previous_response_id: "response-1" }, "openai-chat")).toBe(false)
})

function idToken(accountId: string) {
  const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url")
  return `eyJhbGciOiJub25lIn0.${payload}.signature`
}

async function addAccount(accountId: string, accessToken: string, expiresAt = new Date(Date.now() + 60_000).toISOString()) {
  return registerCodexCredential(providerId, {
    accountId,
    name: accountId,
    secrets: { accessToken, refreshToken: `refresh-${accountId}`, idToken: idToken(accountId), expiresAt },
  })
}

function resolved(account: Awaited<ReturnType<typeof addAccount>>): ResolvedGatewayModel {
  return {
    upstreamModel: "gpt-5",
    upstreamProtocol: "openai-responses",
    pricingGatewayModelId: "codex/gpt-5",
    modelName: "GPT-5",
    providerId,
    providerPrefix: "codex",
    promptCacheKey: true,
    reasoningSummaries: false,
    upstream: {
      baseUrl: "https://chatgpt.com/backend-api/codex",
      protocol: "openai-responses",
      authType: "bearer",
      headers: {},
      apiKeys: [account],
      codex: true,
    },
  }
}

function request(body: Record<string, unknown>) {
  return new Request("http://gateway.test/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer rawroute-gateway-key", "x-api-key": "rawroute-gateway-key", "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

function completedResponse(id: string, text: string) {
  return {
    id,
    object: "response",
    created_at: 1,
    status: "completed",
    model: "gpt-5",
    output: [{ id: `item-${id}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  }
}

function completedStream(response: ReturnType<typeof completedResponse>) {
  return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}

function sendCodex(target: ResolvedGatewayModel, body: Record<string, unknown>, retry?: GatewayRetry, caller?: { workspaceId: string; gatewayKeyId: string }) {
  const prepared = prepareProviderRequest(Buffer.from(JSON.stringify(body)), target, "openai-responses")
  return runInWorkspace(workspace, () => proxyToProvider(request(body), target, prepared, "openai-responses", caller, undefined, retry))
}

beforeEach(async () => {
  originalFetch = globalThis.fetch
  await closeLocalDatabase()
  await closeLocalCache()
  Object.assign(process.env, { NODE_ENV: "test", STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  globalThis.__rawrouteMemoryAudit = []
  _resetMemoryBackend()
  await runInWorkspace(workspace, async () => {
    const provider = await upsertProvider({
      name: "Codex OAuth",
      prefix: "codex",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      protocol: "openai-responses",
      authType: "bearer",
      headers: {},
      enabled: true,
    })
    providerId = provider.id
  })
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  setCodexOAuthFetchForTests(undefined)
  await closeLocalDatabase()
  await closeLocalCache()
})

test("Codex dispatch keeps client credentials, browser and proxy headers out of provider requests", async () => {
  await runInWorkspace(workspace, async () => {
    const target = resolved(await addAccount("acct-headers", "provider-access"))
    target.upstream!.headers = { "x-provider-setting": "configured" }
    const body = { model: "codex/gpt-5", input: "hello" }
    const client = request(body)
    client.headers.set("session-id", "invalid session hint")
    const privateHeaders = ["cookie", "cf-ray", "cf-connecting-ip", "cdn-loop", "x-forwarded-for", "forwarded", "origin", "referer", "sec-fetch-mode", "x-stainless-lang", "x-private-header", "user-agent"]
    for (const name of privateHeaders) client.headers.set(name, "client-only")
    const sent: Headers[] = []
    globalThis.fetch = mock(async (input, init) => {
      if (String(input).includes("/models")) return Response.json({ object: "list", data: [] })
      if (String(input).includes("registry.npmjs.org")) return Response.json({ version: "1.0.0" })
      sent.push(new Headers(init?.headers))
      return Response.json(completedResponse("headers-response", "ok"))
    }) as unknown as typeof fetch
    const prepared = prepareProviderRequest(new TextEncoder().encode(JSON.stringify(body)), target, "openai-responses")
    await proxyToProvider(client, target, prepared, "openai-responses", { workspaceId: workspace.id, gatewayKeyId: "test-key" })
    expect(sent).toHaveLength(1)
    expect(privateHeaders.filter(name => sent[0]!.get(name) === "client-only")).toEqual([])
    expect(sent[0]!.get("x-provider-setting")).toBe("configured")
    expect(sent[0]!.get("authorization")).toBe("Bearer provider-access")
    expect(sent[0]!.get("session-id")).toMatch(/^[a-f0-9]{64}$/)
  })
})

for (const testCase of [
  { name: "continues a Codex retry after slow preparation", advanceTo: 51_000, posts: 2, dispatches: 2 },
  { name: "stops a Codex retry when the retry deadline expires during slow preparation", advanceTo: 300_000, posts: 1, dispatches: 1 },
]) {
  test(testCase.name, async () => {
    const first = await runInWorkspace(workspace, () => addAccount(`acct-deadline-a-${testCase.advanceTo}`, "first-token"))
    const second = await runInWorkspace(workspace, () => addAccount(`acct-deadline-b-${testCase.advanceTo}`, "expired-token", new Date(Date.now() - 60_000).toISOString()))
    const target = resolved(first)
    target.upstream!.apiKeys = [first, second]
    let now = 0
    const retry = new GatewayRetry({ traffic: new RetryTraffic(), now: () => now })
    let posts = 0
    setCodexOAuthFetchForTests((async () => {
      now = testCase.advanceTo
      return Response.json({ access_token: "refreshed", refresh_token: "next", id_token: idToken(`acct-deadline-b-${testCase.advanceTo}`), expires_in: 3600 })
    }) as unknown as typeof fetch)
    globalThis.fetch = mock(async (input, init) => {
      if (String(input).includes("/models")) return Response.json({ object: "list", data: [] })
      if (init?.method === "POST") { posts++; return Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429, headers: { "retry-after": "120" } }) }
      return Response.json({})
    }) as unknown as typeof fetch
    const result = await sendCodex(target, { model: "gpt-5", input: "hello" }, retry, { workspaceId: workspace.id, gatewayKeyId: "deadline-key" })
    expect(posts).toBe(testCase.posts)
    expect(retry.count).toBe(testCase.dispatches)
    expect(result.response.status).toBe(429)
    expect(result.response.headers.get("retry-after")).toBe("120")
  })
}

test("falls back to another Codex account when session preparation fails before dispatch", async () => {
  await runInWorkspace(workspace, async () => {
    const first = await addAccount("acct-prep-failed", "expired", new Date(Date.now() - 60_000).toISOString())
    const second = await addAccount("acct-prep-healthy", "healthy")
    const target = resolved(first)
    target.upstream!.apiKeys = [first, second]
    setCodexOAuthFetchForTests((async () => Response.json({ error: "invalid_grant" }, { status: 400 })) as unknown as typeof fetch)
    const sent: string[] = []
    globalThis.fetch = mock(async (input, init) => {
      if (String(input).includes("/models")) return Response.json({ models: [] })
      sent.push(new Headers(init?.headers).get("authorization") || "")
      return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: completedResponse("fallback-response", "ok") })}\n\n`, { headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    const body = { model: "gpt-5", input: "hello" }
    const result = await proxyToProvider(request(body), target, prepareProviderRequest(new TextEncoder().encode(JSON.stringify(body)), target, "openai-responses"), "openai-responses", { workspaceId: workspace.id, gatewayKeyId: "prep-key" }, undefined, new GatewayRetry())
    expect(result.response.status).toBe(200)
    expect(sent).toEqual(["Bearer healthy"])
  })
})

test("refreshes an expired Codex session before direct execution", async () => {
  const account = await runInWorkspace(workspace, () => addAccount("acct-refresh", "expired-token", new Date(Date.now() - 60_000).toISOString()))
  const oauthCalls: string[] = []
  setCodexOAuthFetchForTests((async (input, init) => {
    const body = await new Request(input, init).text()
    oauthCalls.push(body)
    return Response.json({ access_token: "fresh-access-token", refresh_token: "fresh-refresh-token", id_token: idToken("acct-refresh"), expires_in: 3600 })
  }) as typeof fetch)
  const calls: Array<{ url: string; authorization: string | null; accountId: string | null; body: string }> = []
  globalThis.fetch = mock(async (input, init) => {
    const url = String(input)
    if (url.includes("registry.npmjs.org")) return Response.json({ version: "1.0.0" })
    if (url.includes("/models")) return Response.json({ object: "list", data: [] })
    calls.push({ url, authorization: new Headers(init?.headers).get("authorization"), accountId: new Headers(init?.headers).get("chatgpt-account-id"), body: String(init?.body) })
    const value = completedResponse("refresh-response", "refreshed")
    return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: value })}\n\n`, { headers: { "content-type": "text/event-stream" } })
  }) as unknown as typeof fetch

  await runInWorkspace(workspace, async () => {
    const target = resolved(account)
    const body = { model: "codex/gpt-5", input: "hello" }
    const prepared = prepareProviderRequest(new TextEncoder().encode(JSON.stringify(body)), target, "openai-responses")
    const result = await proxyToProvider(request(body), target, prepared, "openai-responses")
    expect(result.response.status).toBe(200)
    await result.response.text()
    expect(await listProviderApiKeys(providerId)).toHaveLength(1)
  })

  expect(oauthCalls).toHaveLength(1)
  expect(oauthCalls[0]).toContain("refresh-acct-refresh")
  expect(calls.length).toBeGreaterThan(0)
  expect(calls.every((call) => call.authorization === "Bearer fresh-access-token" && call.accountId === "acct-refresh")).toBe(true)
  expect(JSON.stringify(calls)).not.toContain("rawroute-gateway-key")
})

test("keeps Codex replay state isolated across credentials and callers", async () => {
  const firstAccount = await runInWorkspace(workspace, () => addAccount("acct-first", "first-access-token"))
  const secondAccount = await runInWorkspace(workspace, () => addAccount("acct-second", "second-access-token"))
  const allAccounts = await runInWorkspace(workspace, () => listProviderApiKeys(providerId))
  const first = allAccounts.find((entry) => entry.id === firstAccount.id)!
  const second = allAccounts.find((entry) => entry.id === secondAccount.id)!
  const requests: Array<{ accountId: string | null; body: Record<string, unknown> }> = []
  let responseIndex = 0
  globalThis.fetch = mock(async (input, init) => {
    if (String(input).includes("registry.npmjs.org")) return Response.json({ version: "1.0.0" })
    if (String(input).includes("/models")) return Response.json({ object: "list", data: [] })
    requests.push({ accountId: new Headers(init?.headers).get("chatgpt-account-id"), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
    const response = completedResponse(`response-${++responseIndex}`, responseIndex === 1 ? "private-first-conversation" : "second caller")
    return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`, { headers: { "content-type": "text/event-stream" } })
  }) as unknown as typeof fetch

  await runInWorkspace(workspace, async () => {
    for (const { account, body, gatewayKeyId } of [
      { account: first, body: { model: "codex/gpt-5", input: "private-first-conversation" }, gatewayKeyId: "caller-one" },
      { account: first, body: { model: "codex/gpt-5", previous_response_id: "response-1", input: "first-caller-followup" }, gatewayKeyId: "caller-one" },
      { account: second, body: { model: "codex/gpt-5", previous_response_id: "response-1", input: "private-second-request" }, gatewayKeyId: "caller-two" },
    ] as const) {
      const target = resolved(account)
      const prepared = prepareProviderRequest(new TextEncoder().encode(JSON.stringify(body)), target, "openai-responses")
      const result = await proxyToProvider(request(body), target, prepared, "openai-responses", { workspaceId: workspace.id, gatewayKeyId })
      expect(result.response.status).toBe(200)
      await result.response.text()
    }
  })

  expect(requests.map((entry) => entry.accountId)).toEqual(["acct-first", "acct-first", "acct-second"])
  expect(JSON.stringify(requests[1]?.body)).toContain("private-first-conversation")
  expect(JSON.stringify(requests[1]?.body)).toContain("first-caller-followup")
  expect(JSON.stringify(requests[2]?.body)).toContain("response-1")
  expect(JSON.stringify(requests[2]?.body)).toContain("private-second-request")
  expect(JSON.stringify(requests[2]?.body)).not.toContain("private-first-conversation")
  expect(JSON.stringify(requests)).not.toContain("rawroute-gateway-key")
})

test.each([null, "application/octet-stream"])("collects Codex stream usage with content type %s", async (contentType) => {
  await runInWorkspace(workspace, async () => {
    const target = resolved(await addAccount("acct-usage", "access-usage"))
    const response = completedResponse("resp-usage", "ok")
    const frame = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`
    globalThis.fetch = mock(async (input) => {
      if (String(input).includes("registry.npmjs.org")) return Response.json({ version: "1.0.0" })
      if (String(input).includes("/models")) return Response.json({ object: "list", models: [] })
      return new Response(new TextEncoder().encode(frame), { headers: contentType ? { "content-type": contentType } : {} })
    }) as unknown as typeof fetch

    const body = { model: "codex/gpt-5", input: "hello", stream: true }
    const prepared = prepareProviderRequest(new TextEncoder().encode(JSON.stringify(body)), target, "openai-responses")
    const result = await proxyToProvider(request(body), target, prepared, "openai-responses")
    expect(await result.response.text()).toContain("response.completed")
    await expect(result.streamUsage).resolves.toMatchObject({ terminalEventSeen: true, usage: { input: 2, output: 1 } })
    expect(result.response.headers.get("content-type")).toContain("text/event-stream")
  })
})

test("keeps a Responses item continuation on its originating Codex account", async () => {
  const accountA = await runInWorkspace(workspace, () => addAccount("acct-a", "access-a"))
  const accountB = await runInWorkspace(workspace, () => addAccount("acct-b", "access-b"))
  const requests: Array<{ accountId: string | null; body: Record<string, unknown> }> = []
  globalThis.fetch = mock(async (input, init) => {
    if (String(input).includes("registry.npmjs.org")) return Response.json({ version: "1.0.0" })
    if (String(input).includes("/models")) return Response.json({ object: "list", models: [] })
    const accountId = new Headers(init?.headers).get("chatgpt-account-id")
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    requests.push({ accountId, body })
    const response = completedResponse("response-item", "private replayed output")
    const item = response.output[0]
    const wire = [
      ": provider heartbeat\r\n\r\n",
      `event: response.output_item.done\r\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\r\n\r\n`,
      ": another heartbeat\n\n",
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
    ].join("")
    const bytes = new TextEncoder().encode(wire)
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    }), { headers: { "content-type": "text/event-stream" } })
  }) as unknown as typeof fetch

  await runInWorkspace(workspace, async () => {
    const firstTarget = resolved(accountB)
    firstTarget.upstream!.apiKeys = [accountB, accountA]
    const firstBody = { model: "codex/gpt-5", input: "first request", stream: true }
    const first = await proxyToProvider(request(firstBody), firstTarget, prepareProviderRequest(new TextEncoder().encode(JSON.stringify(firstBody)), firstTarget, "openai-responses"), "openai-responses", { workspaceId: workspace.id, gatewayKeyId: "caller-item" })
    expect(first.response.status).toBe(200)
    await first.response.text()
    await expect(first.streamUsage).resolves.toMatchObject({ terminalEventSeen: true, usage: { input: 2, output: 1 } })

    const secondTarget = resolved(accountA)
    secondTarget.upstream!.apiKeys = [accountA, accountB]
    const secondBody = { model: "codex/gpt-5", input: [{ type: "item_reference", id: "item-response-item" }] }
    const second = await proxyToProvider(request(secondBody), secondTarget, prepareProviderRequest(new TextEncoder().encode(JSON.stringify(secondBody)), secondTarget, "openai-responses"), "openai-responses", { workspaceId: workspace.id, gatewayKeyId: "caller-item" })
    expect(second.response.status).toBe(200)
    await second.response.text()
  })

  expect(requests.map((entry) => entry.accountId)).toEqual(["acct-b", "acct-b"])
  expect(JSON.stringify(requests[1]?.body)).toContain("private replayed output")
})

test("sends Codex Session-Id for headerless turns and body cache keys", async () => {
  const sessions: (string | null)[] = []
  globalThis.fetch = mock(async (input, init) => {
    if (String(input).includes("registry.npmjs.org")) return Response.json({ version: "1.0.0" })
    if (String(input).includes("/models")) return Response.json({ data: [] })
    sessions.push(new Headers(init?.headers).get("session-id"))
    const response = completedResponse(`cache-${sessions.length}`, "ok")
    return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`, { headers: { "content-type": "text/event-stream" } })
  }) as unknown as typeof fetch
  await runInWorkspace(workspace, async () => {
    const target = resolved(await addAccount("acct-cache", "token"))
    const send = async (payload: Record<string, unknown>, gatewayKeyId = "key", session?: string) => {
      const body = { model: "codex/gpt-5", ...payload }
      const req = request(body)
      if (session) req.headers.set("Session-Id", session)
      const prepared = prepareProviderRequest(Buffer.from(JSON.stringify(body)), target, "openai-responses")
      const result = await proxyToProvider(req, target, prepared, "openai-responses", { workspaceId: workspace.id, gatewayKeyId })
      expect(result.response.status).toBe(200)
    }
    await send({ input: "first" })
    await send({ input: [{ role: "user", content: [{ type: "input_text", text: "first" }] }, { role: "user", content: "next" }] })
    await send({ input: "first" }, "other")
    await send({ input: "first", prompt_cache_key: "client-key" })
    await send({ input: "first", prompt_cache_key: "client-key" }, "key", "existing")
  })
  expect(sessions[0]).toMatch(/^[a-f0-9]{64}$/)
  expect(sessions[1]).toBe(sessions[0])
  expect(sessions[2]).not.toBe(sessions[0])
  expect(sessions.slice(3)).toEqual(["client-key", "existing"])
})

test("filters Codex fields after conversion and keeps metadata session affinity scoped to the caller", async () => {
  const posts: Array<{ body: Record<string, unknown>; session: string | null }> = []
  globalThis.fetch = mock(async (input, init) => {
    if (String(input).includes("registry.npmjs.org")) return Response.json({ version: "1.0.0" })
    if (String(input).includes("/models")) return Response.json({ data: [] })
    posts.push({ body: JSON.parse(String(init?.body)), session: new Headers(init?.headers).get("session-id") })
    const response = completedResponse("metadata-" + posts.length, "ok")
    return new Response("event: response.completed\ndata: " + JSON.stringify({ type: "response.completed", response }) + "\n\n", { headers: { "content-type": "text/event-stream" } })
  }) as unknown as typeof fetch

  await runInWorkspace(workspace, async () => {
    const target = resolved(await addAccount("acct-metadata", "token"))
    const defaults = { temperature: 0.7, metadata: { user_id: "client_session_7abc" } }
    const fields = { ...defaults, service_tier: "auto" }
    const messages = [{ role: "user", content: "chat" }]
    const turns = [
      { protocol: "openai-chat", payload: { messages, reasoning_effort: "high", ...fields } },
      { protocol: "openai-responses", payload: { input: "second", reasoning: { effort: "high" } }, options: { requestDefaults: { payload: defaults }, serviceTierOverride: "auto" } },
      { protocol: "anthropic-messages", payload: { messages: [{ role: "user", content: "third" }], max_tokens: 100, thinking: { type: "adaptive" }, output_config: { effort: "high" } }, options: { customPayload: fields } },
      { protocol: "openai-responses", payload: { input: "second", ...fields, reasoning: { effort: "high" } }, otherCaller: true },
    ] as const
    for (const turn of turns) {
      const body = { model: "codex/gpt-5", ...turn.payload }
      const selected = { ...target, ...("options" in turn ? turn.options : {}) }
      const prepared = prepareProviderRequest(Buffer.from(JSON.stringify(body)), selected, turn.protocol)
      const result = await proxyToProvider(request(body), selected, prepared, turn.protocol, {
        workspaceId: workspace.id, gatewayKeyId: "otherCaller" in turn ? "other" : "key",
      })
      expect(result.response.status).toBe(200)
      await result.response.text()
    }
  })
  expect(posts).toHaveLength(4)
  for (const { body } of posts) {
    expect(body).not.toHaveProperty("metadata")
    expect(body).not.toHaveProperty("temperature")
    expect(body).not.toHaveProperty("service_tier")
    expect(body).toMatchObject({ model: "gpt-5", reasoning: { effort: "high" }, store: false, stream: true })
  }
  expect(posts[0]!.session).toMatch(/^[a-f0-9]{64}$/)
  expect(posts[1]!.session).toBe(posts[0]!.session)
  expect(posts[2]!.session).toBe(posts[0]!.session)
  expect(posts[3]!.session).not.toBe(posts[0]!.session)
})

test("counts only Codex inference POSTs toward retry state", async () => {
  const account = await runInWorkspace(workspace, () => addAccount("acct-count-posts", "expired-count", new Date(Date.now() - 60_000).toISOString()))
  const target = resolved(account)
  const now = 0
  const retry = new GatewayRetry({ traffic: new RetryTraffic(), now: () => now })
  const requests: Array<{ method: string; host: string; path: string }> = []
  const inference: string[] = []
  globalThis.fetch = mock(async (input, init) => {
    const url = new URL(String(input))
    const method = (init?.method || "GET").toUpperCase()
    requests.push({ method, host: url.hostname, path: url.pathname })
    if (url.hostname === "auth.openai.com" && url.pathname.endsWith("/oauth/token")) {
      return Response.json({ access_token: "fresh-count", refresh_token: "next", id_token: idToken("acct-count-posts"), expires_in: 3600 })
    }
    if (url.hostname === "registry.npmjs.org") return Response.json({ version: "1.0.0" })
    if (url.pathname.endsWith("/models")) return Response.json({ models: [{ slug: "gpt-5" }] })
    if (url.pathname.endsWith("/responses") && method === "POST") {
      inference.push(new Headers(init?.headers).get("authorization") || "")
      return completedStream(completedResponse("count-response", "ok"))
    }
    return Response.json({ error: { message: "unexpected request" } }, { status: 500 })
  }) as unknown as typeof fetch

  const result = await sendCodex(target, { model: "gpt-5", input: "hello" }, retry)
  expect(result.response.status).toBe(200)
  await result.response.text()
  expect(requests.some(entry => entry.method === "POST" && entry.host === "auth.openai.com" && entry.path === "/oauth/token")).toBe(true)
  expect(requests.some(entry => entry.method === "GET" && entry.host === "chatgpt.com" && entry.path.endsWith("/models"))).toBe(true)
  expect(inference).toEqual(["Bearer fresh-count"])
  expect(retry.count).toBe(1)
})

for (const failure of [
  { name: "rate-limit", status: 429, body: { error: { code: "rate_limit_exceeded" } } },
  { name: "quota", status: 402, body: { error: { code: "insufficient_quota" } } },
] as const) {
  test(`does not rotate Codex credentials after a ${failure.name} rejection`, async () => {
    const [first, second] = await runInWorkspace(workspace, async () => [
      await addAccount(`acct-fallback-a-${failure.name}`, `token-a-${failure.name}`),
      await addAccount(`acct-fallback-b-${failure.name}`, `token-b-${failure.name}`),
    ] as const)
    const target = resolved(first)
    target.upstream!.apiKeys = [first, second]
    const now = 100_000
    const retry = new GatewayRetry({ traffic: new RetryTraffic(), now: () => now })
    // Combo context: a fallback member is reserved, so do not rotate here.
    retry.reserveFallback = true
    const auths: string[] = []
    let posts = 0
    globalThis.fetch = mock(async (input, init) => {
      if (String(input).includes("/models")) return Response.json({ models: [] })
      auths.push(new Headers(init?.headers).get("authorization") || "")
      if (++posts === 1) return Response.json(failure.body, { status: failure.status, headers: { "retry-after": "120" } })
      return completedStream(completedResponse(`fallback-${failure.name}`, "ok"))
    }) as unknown as typeof fetch

    const result = await sendCodex(target, { model: "gpt-5", input: "hello" }, retry)
    expect(result.response.status).toBe(failure.status)
    expect(posts).toBe(1)
    expect(retry.count).toBe(1)
    expect(auths).toEqual([`Bearer token-a-${failure.name}`])
  })
}

test("does not fall back for a pinned Codex continuation after a rate limit", async () => {
  const [first, second] = await runInWorkspace(workspace, async () => [
    await addAccount("acct-pinned-a", "token-pinned-a"),
    await addAccount("acct-pinned-b", "token-pinned-b"),
  ] as const)
  const caller = { workspaceId: workspace.id, gatewayKeyId: "pinned-key" }
  const now = 100_000
  const traffic = new RetryTraffic()
  const auths: string[] = []
  let posts = 0
  globalThis.fetch = mock(async (input, init) => {
    if (String(input).includes("/models")) return Response.json({ models: [] })
    auths.push(new Headers(init?.headers).get("authorization") || "")
    if (++posts === 1) return completedStream(completedResponse("pinned-response", "first"))
    return Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429, headers: { "retry-after": "120" } })
  }) as unknown as typeof fetch

  const firstResult = await sendCodex(resolved(first), { model: "gpt-5", input: "first" }, new GatewayRetry({ traffic, now: () => now }), caller)
  expect(firstResult.response.status).toBe(200)
  await firstResult.response.text()

  const target = resolved(first)
  target.upstream!.apiKeys = [first, second]
  const secondResult = await sendCodex(target, { model: "gpt-5", previous_response_id: "pinned-response", input: "follow up" }, new GatewayRetry({ traffic, now: () => now }), caller)
  expect(secondResult.response.status).toBe(429)
  expect(secondResult.response.headers.get("retry-after")).toBe("120")
  await secondResult.response.text()
  expect(posts).toBe(2)
  expect(auths).toEqual(["Bearer token-pinned-a", "Bearer token-pinned-a"])
})

test("shares Codex cooldown across requests and returns a safe remaining hint when no account is usable", async () => {
  const [first, second] = await runInWorkspace(workspace, async () => [
    await addAccount("acct-cooldown-a", "token-cool-a"),
    await addAccount("acct-cooldown-b", "token-cool-b"),
  ] as const)
  let now = 100_000
  const traffic = new RetryTraffic()
  const auths: string[] = []
  globalThis.fetch = mock(async (input, init) => {
    if (String(input).includes("/models")) return Response.json({ models: [] })
    const authorization = new Headers(init?.headers).get("authorization") || ""
    auths.push(authorization)
    if (authorization === "Bearer token-cool-a") {
      return Response.json({ error: { code: "rate_limit_exceeded", message: "account acct-cooldown-a exhausted" } }, { status: 429, headers: { "retry-after": "120" } })
    }
    return completedStream(completedResponse("cooldown-response", "ok"))
  }) as unknown as typeof fetch

  const blocked = await sendCodex(resolved(first), { model: "gpt-5", input: "hello" }, new GatewayRetry({ traffic, now: () => now }))
  expect(blocked.response.status).toBe(429)
  await blocked.response.text()
  expect(auths).toEqual(["Bearer token-cool-a"])

  now += 10_000
  const hintedRetry = new GatewayRetry({ traffic, now: () => now })
  const hinted = await sendCodex(resolved(first), { model: "gpt-5", input: "hello" }, hintedRetry)
  expect(auths).toHaveLength(1)
  expect(hintedRetry.count).toBe(0)
  expect(hinted.response.status).toBe(429)
  expect(hinted.response.headers.get("retry-after")).toBe("110")
  const hintedBody = await hinted.response.text()
  expect(hintedBody).not.toContain("acct-cooldown-a")
  expect(hintedBody).not.toContain("token-cool-a")

  const target = resolved(first)
  target.upstream!.apiKeys = [first, second]
  const fallbackRetry = new GatewayRetry({ traffic, now: () => now })
  const fallback = await sendCodex(target, { model: "gpt-5", input: "hello" }, fallbackRetry)
  expect(fallback.response.status).toBe(200)
  await fallback.response.text()
  expect(fallbackRetry.count).toBe(1)
  expect(auths).toEqual(["Bearer token-cool-a", "Bearer token-cool-b"])

  // B succeeding must not erase A's rate-limit history.
  now += 20_000
  const repeated = await sendCodex(resolved(first), { model: "gpt-5", input: "hello" }, new GatewayRetry({ traffic, now: () => now }))
  expect(repeated.response.headers.get("retry-after")).toBe("90")
  expect(auths).toHaveLength(2)
})

for (const outcome of [
  {
    name: "server status",
    status: 500,
    errorCode: undefined,
    respond: async () => Response.json({ error: { message: "Internal server error" } }, { status: 500, headers: { "retry-after": "30" } }),
  },
  {
    name: "network failure",
    status: 502,
    errorCode: "provider_request_outcome_unknown",
    respond: async () => { throw new Error("connection lost") },
  },
  {
    name: "response payload",
    status: 502,
    errorCode: "provider_request_outcome_unknown",
    respond: async () => new Response('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n', {
      headers: { "content-type": "text/event-stream" },
    }),
  },
] as const) {
  test(`does not replay a Codex request after ambiguous ${outcome.name}`, async () => {
    const suffix = outcome.name.replaceAll(" ", "-")
    const [first, second] = await runInWorkspace(workspace, async () => [
      await addAccount(`acct-ambiguous-${suffix}-a`, `token-${suffix}-a`),
      await addAccount(`acct-ambiguous-${suffix}-b`, `token-${suffix}-b`),
    ] as const)
    const target = resolved(first)
    target.upstream!.apiKeys = [first, second]
    const retry = new GatewayRetry({ traffic: new RetryTraffic(), now: () => 100_000 })
    const auths: string[] = []
    globalThis.fetch = mock(async (input, init) => {
      if (String(input).includes("/models")) return Response.json({ models: [] })
      auths.push(new Headers(init?.headers).get("authorization") || "")
      return outcome.respond()
    }) as unknown as typeof fetch

    const result = await sendCodex(target, { model: "gpt-5", input: "hello" }, retry)
    expect(result.response.status).toBe(outcome.status)
    if (outcome.errorCode) await expect(result.response.json()).resolves.toMatchObject({ error: { code: outcome.errorCode } })
    else await result.response.text()
    expect(auths).toEqual([`Bearer token-${suffix}-a`])
    expect(retry.count).toBe(1)
  })
}

test("does not replay after accepting a Codex SSE response", async () => {
  const [first, second] = await runInWorkspace(workspace, async () => [
    await addAccount("acct-accepted-sse-a", "token-sse-a"),
    await addAccount("acct-accepted-sse-b", "token-sse-b"),
  ] as const)
  const target = resolved(first)
  target.upstream!.apiKeys = [first, second]
  const now = 100_000
  const retry = new GatewayRetry({ traffic: new RetryTraffic(), now: () => now })
  const auths: string[] = []
  globalThis.fetch = mock(async (input, init) => {
    if (String(input).includes("/models")) return Response.json({ models: [] })
    auths.push(new Headers(init?.headers).get("authorization") || "")
    if (auths.length > 1) return completedStream(completedResponse("accepted-sse-fallback", "wrong"))
    const created = { type: "response.created", response: { ...completedResponse("accepted-sse", "partial"), status: "in_progress", output: [] } }
    return new Response(`event: response.created\ndata: ${JSON.stringify(created)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    })
  }) as unknown as typeof fetch

  const result = await sendCodex(target, { model: "gpt-5", input: "hello", stream: true }, retry)
  expect(result.response.status).toBe(200)
  expect(await result.response.text()).toContain("response.created")
  await expect(result.streamUsage).resolves.toMatchObject({ terminalEventSeen: false })
  expect(auths).toEqual(["Bearer token-sse-a"])
  expect(retry.count).toBe(1)
})
