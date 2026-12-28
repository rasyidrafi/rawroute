import { liveDelegationTool, liveInputTranscriptionModel, liveModel } from "../../contracts/catalog"
import { describe, expect, test } from "bun:test"
import type { ProviderApiKey } from "../../contracts/domain"
import { CodexLiveError, createCodexLiveAdapter, StandardRealtimeSidebandError } from "./realtime"
import { CodexAccountUnavailableError, CodexLiveHangupError, hangupCodexLiveCall, setCodexUpstreamFetchForTests } from "./upstream"

const account = { id: "credential", providerId: "codex", accountId: "account" } as ProviderApiKey

describe("Codex live upstream", () => {
  test("sends V3 bootstrap and defers authenticated duplex sideband until claimed", async () => {
    let upgradeHeaders: Headers | undefined
    const messages: string[] = []
    const hangups: string[] = []
    const serverClosed = Promise.withResolvers<void>()
    const server = Bun.serve({
      port: 0,
      fetch(request, server) {
        upgradeHeaders = request.headers
        if (server.upgrade(request)) return
        return new Response(null, { status: 400 })
      },
      websocket: {
        message(ws, message) { messages.push(String(message)); ws.send(message) },
        close() { serverClosed.resolve() },
      },
    })
    let sent: { url: string; init: RequestInit; expected?: string } | undefined
    let connects = 0
    const live = createCodexLiveAdapter({
      prepare: async () => ({ account, sessionVersion: 1 }),
      fetch: async (_account, url, init, _version, _before, expected) => {
        sent = { url: String(url), init: init || {}, expected }
        return new Response("v=0\r\nanswer", { status: 201, headers: { location: "/v1/live/call-123", "content-type": "application/sdp" } })
      },
      headers: async (_account, expected) => ({ authorization: "Bearer mock-token", "chatgpt-account-id": expected }),
      hangup: async (id, headers) => { hangups.push(`${id}:${headers["chatgpt-account-id"]}`) },
      socket: (url, headers) => {
        connects++
        expect(url).toBe("wss://api.openai.com/v1/live/call-123")
        const Client = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket
        return new Client(`ws://127.0.0.1:${server.port}/live/call-123`, { headers })
      },
    })
    const controller = new AbortController()
    const history = [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }]
    try {
      const call = await live(account, "v=0\r\noffer", "hello", controller.signal, {
        type: "realtime", model: liveModel, instructions: "hello",
        audio: { input: { transcription: { model: liveInputTranscriptionModel } }, output: { voice: "breeze" } },
        tools: [liveDelegationTool], tool_choice: "auto", initial_items: history,
      })
      expect(call.sdp).toBe("v=0\r\nanswer")
      expect(connects).toBe(0)
      expect(sent?.url).toBe("https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas")
      expect(sent?.expected).toBe("account")
      expect(new Headers(sent?.init.headers).get("openai-alpha")).toBe("quicksilver=v2")
      expect(JSON.parse(String(sent?.init.body))).toEqual({ sdp: "v=0\r\noffer", session: { model: "gpt-live-1.1-codex", instructions: "hello", audio: { output: { voice: "breeze" } }, delegation: { type: "client" }, initial_items: history } })
      const ws = await call.connect()
      expect(ws.readyState).toBe(WebSocket.OPEN)
      expect(upgradeHeaders?.get("authorization")).toBe("Bearer mock-token")
      expect(upgradeHeaders?.get("openai-alpha")).toBe("quicksilver=v2")
      expect(upgradeHeaders?.get("chatgpt-account-id")).toBe("account")
      const received = new Promise<string>(resolve => ws.addEventListener("message", event => resolve(String(event.data)), { once: true }))
      ws.send('{"type":"session.update"}')
      expect(await received).toBe('{"type":"session.update"}')
      await expect(call.connect()).rejects.toThrow("already been claimed")
      const closed = new Promise<void>(resolve => ws.addEventListener("close", () => resolve(), { once: true }))
      controller.abort()
      await Promise.all([closed, serverClosed.promise])
      expect(await call.terminate()).toBe(true)
      expect(messages).toEqual(['{"type":"session.update"}', '{"type":"session.close"}'])
      expect(hangups).toEqual(["call-123:account"])
    } finally { server.stop(true) }
  })

  test("rejects malformed upstream locations and cancellation", async () => {
    const controller = new AbortController()
    let sockets = 0
    const live = createCodexLiveAdapter({
      prepare: async () => ({ account, sessionVersion: 1 }),
      fetch: async () => new Response("answer", { status: 201, headers: { location: "/v1/live/invalid%2Fid" } }),
      headers: async () => ({ authorization: "Bearer mock-token", "chatgpt-account-id": "account" }),
      hangup: async () => {},
      socket: () => { sockets++; throw new Error("unexpected") },
    })
    await expect(live(account, "offer", "", controller.signal)).rejects.toThrow("invalid location")
    controller.abort()
    await expect(live(account, "offer", "", controller.signal)).rejects.toThrow("cancelled")
    expect(sockets).toBe(0)
  })

  test("hangs up an unclaimed call exactly once when aborted", async () => {
    const controller = new AbortController()
    const hangups: Array<{ id: string; headers: Record<string, string> }> = []
    const live = createCodexLiveAdapter({
      prepare: async () => ({ account, sessionVersion: 1 }),
      fetch: async () => new Response("answer", { status: 201, headers: { location: "/v1/live/call-123" } }),
      headers: async (_account, id) => ({ authorization: "Bearer mock-token", "chatgpt-account-id": id }),
      hangup: async (id, headers) => { hangups.push({ id, headers }) },
      socket: () => { throw new Error("unexpected connection") },
    })
    const call = await live(account, "offer", "", controller.signal)
    controller.abort()
    controller.abort()
    await expect(call.connect()).rejects.toThrow("cancelled")
    expect(await call.terminate()).toBe(true)
    expect(hangups).toEqual([{ id: "call-123", headers: { authorization: "Bearer mock-token", "chatgpt-account-id": "account" } }])
  })

  test("shares termination, retries an uncertain failure and refreshes after 401", async () => {
    const controller = new AbortController()
    let rejectFirst!: (error: Error) => void
    let notifyStarted!: () => void
    const started = new Promise<void>(resolve => { notifyStarted = resolve })
    let attempts = 0
    const refreshes: boolean[] = []
    const live = createCodexLiveAdapter({
      prepare: async () => ({ account, sessionVersion: 1 }),
      fetch: async () => new Response("answer", { status: 201, headers: { location: "/v1/live/call-123" } }),
      headers: async (_account, id, force) => {
        refreshes.push(Boolean(force))
        return { authorization: force ? "Bearer refreshed" : "Bearer expired", "chatgpt-account-id": id }
      },
      hangup: async (_id, headers) => {
        attempts++
        if (attempts === 1) return await new Promise<void>((_resolve, reject) => { rejectFirst = reject; notifyStarted() })
        if (attempts === 2) throw new CodexLiveHangupError(401)
        expect(headers.authorization).toBe("Bearer refreshed")
      },
      socket: () => { throw new Error("unexpected connection") },
    })
    const call = await live(account, "offer", "", controller.signal)
    controller.abort()
    const first = call.terminate()
    const concurrent = call.terminate()
    expect(first).toBe(concurrent)
    await started
    rejectFirst(new Error("network failure"))
    expect(await first).toBe(false)
    expect(await concurrent).toBe(false)
    expect(await call.terminate()).toBe(true)
    expect(await call.terminate()).toBe(true)
    expect(attempts).toBe(3)
    expect(refreshes).toEqual([false, false, true])
  })

  test("uses the standard realtime hangup endpoint with the pinned headers", async () => {
    let request: { url: string; init?: RequestInit } | undefined
    setCodexUpstreamFetchForTests(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      request = { url: String(input), init }
      return new Response(null, { status: 200 })
    }, { preconnect: fetch.preconnect }))
    try {
      const headers = { authorization: "Bearer mock-token", "chatgpt-account-id": "account" }
      await hangupCodexLiveCall("call-123", headers)
      expect(request?.url).toBe("https://api.openai.com/v1/realtime/calls/call-123/hangup")
      expect(request?.init?.method).toBe("POST")
      expect(request?.init?.headers).toEqual(headers)
      expect(request?.init?.signal?.aborted).toBe(false)
    } finally { setCodexUpstreamFetchForTests(undefined) }
  })

  test("an unavailable expired credential leaves termination retryable", async () => {
    let credentialAvailable = false
    const live = createCodexLiveAdapter({
      prepare: async () => ({ account, sessionVersion: 1 }),
      fetch: async () => new Response("answer", { status: 201, headers: { location: "/v1/live/call-123" } }),
      headers: async (_account, id) => {
        if (!credentialAvailable) throw new Error("refresh unavailable")
        return { authorization: "Bearer renewed", "chatgpt-account-id": id }
      },
      hangup: async (_id, headers) => { expect(headers.authorization).toBe("Bearer renewed") },
      socket: () => { throw new Error("unexpected connection") },
    })
    const call = await live(account, "offer", "", new AbortController().signal)
    expect(await call.terminate()).toBe(false)
    credentialAvailable = true
    expect(await call.terminate()).toBe(true)
  })

  test("bootstrap errors after the call ID expose retryable termination", async () => {
    let attempts = 0
    const live = createCodexLiveAdapter({
      prepare: async () => ({ account, sessionVersion: 1 }),
      fetch: async () => new Response("", { status: 201, headers: { location: "/v1/live/call-123" } }),
      headers: async (_account, id) => ({ authorization: "Bearer mock", "chatgpt-account-id": id }),
      hangup: async () => { if (++attempts === 1) throw new Error("unavailable") },
      socket: () => { throw new Error("unexpected connection") },
    })
    let failure: unknown
    try { await live(account, "offer", "", new AbortController().signal) } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(CodexLiveError)
    const terminate = (failure as CodexLiveError).terminate!
    expect(await terminate()).toBe(false)
    expect(await terminate()).toBe(true)
    expect(attempts).toBe(2)
  })

  test("rejects an account identity change before dispatch", async () => {
    let dispatched = false
    const live = createCodexLiveAdapter({
      prepare: async () => ({ account: { ...account, accountId: "different" }, sessionVersion: 1 }),
      fetch: async () => { dispatched = true; throw new Error("unexpected") },
      headers: async (_account, id) => ({ authorization: "Bearer mock", "chatgpt-account-id": id }),
      hangup: async () => {},
      socket: () => { throw new Error("unexpected connection") },
    })
    await expect(live(account, "offer", "", new AbortController().signal)).rejects.toThrow("account is unavailable")
    expect(dispatched).toBe(false)
  })

  test("aborted bootstrap with a known call ID exposes termination", async () => {
    const controller = new AbortController()
    let finishBody!: () => void
    let reading!: () => void
    const started = new Promise<void>(resolve => { reading = resolve })
    const live = createCodexLiveAdapter({
      prepare: async () => ({ account, sessionVersion: 1 }),
      fetch: async () => new Response(new ReadableStream({
        start(stream) { finishBody = () => { stream.enqueue(new TextEncoder().encode("answer")); stream.close() } },
        pull() { reading() },
      }), { status: 201, headers: { location: "/v1/live/call-123" } }),
      headers: async (_account, id) => ({ authorization: "Bearer mock", "chatgpt-account-id": id }),
      hangup: async () => {},
      socket: () => { throw new Error("unexpected connection") },
    })
    const pending = live(account, "offer", "", controller.signal)
    await started
    controller.abort()
    finishBody()
    const failure = await pending.catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(CodexLiveError)
    expect(await (failure as CodexLiveError).terminate!()).toBe(true)
  })

  test("uses the last pinned credentials for hangup after account removal or disable", async () => {
    let state: "enabled" | "disabled" | "replaced" = "enabled"
    const used: Record<string, string>[] = []
    const live = createCodexLiveAdapter({
      prepare: async () => ({ account, sessionVersion: 1 }),
      fetch: async (_account, _url, _init, _version, _before, _id, onHeaders) => {
        onHeaders?.({ authorization: "Bearer original", "chatgpt-account-id": "account" })
        return new Response("answer", { status: 201, headers: { location: "/v1/live/call-123" } })
      },
      headers: async () => {
        if (state === "disabled") throw new CodexAccountUnavailableError()
        if (state === "replaced") return { authorization: "Bearer replacement", "chatgpt-account-id": "other" }
        return { authorization: "Bearer original", "chatgpt-account-id": "account" }
      },
      hangup: async (_id, headers) => { used.push(headers) },
      socket: () => { throw new Error("unexpected connection") },
    })
    const replaced = await live(account, "offer", "", new AbortController().signal)
    state = "replaced"
    expect(await replaced.terminate()).toBe(false)
    expect(used).toEqual([])
    state = "disabled"
    expect(await replaced.terminate()).toBe(true)
    expect(used).toEqual([{ authorization: "Bearer original", "chatgpt-account-id": "account" }])
  })
})

test("session absent is terminal, but an ambiguous upstream 404 retains the lock", async () => {
  let message = "Not found"
  setCodexUpstreamFetchForTests(Object.assign(async () => Response.json({ error: { message } }, { status: 404 }), { preconnect: fetch.preconnect }))
  try {
    await expect(hangupCodexLiveCall("call", {})).rejects.toBeInstanceOf(CodexLiveHangupError)
    message = "No session found for the provided call_id"
    await hangupCodexLiveCall("call", {})
  } finally { setCodexUpstreamFetchForTests(undefined) }
})

test("standard WebRTC posts the scoped GA session and authenticates its sideband and hangup", async () => {
  const calls: string[] = []
  class Socket extends EventTarget {
    close() { this.dispatchEvent(new Event("close")) }
    send() { throw new Error("Unexpected native frame") }
  }
  const socket = new Socket()
  const session = { type: "realtime", model: "codex/gpt-realtime-2.1", audio: { output: { voice: "cedar" } } }
  const create = createCodexLiveAdapter({
    prepare: async () => ({ account, sessionVersion: 1 }),
    headers: async () => ({ authorization: "Bearer mock", "chatgpt-account-id": "account" }),
    fetch: async () => { throw new Error("Unexpected AVAS call") },
    standardFetch: Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(url))
      expect(init?.redirect).toBe("error")
      expect((init?.body as FormData).get("sdp")).toBe("offer")
      expect(JSON.parse(String((init?.body as FormData).get("session")))).toEqual({ ...session, model: "gpt-realtime-2.1" })
      return new Response("answer", { status: 201, headers: { location: "/v1/realtime/calls/rtc_1" } })
    }, { preconnect: fetch.preconnect }),
    hangup: async (id, headers) => { calls.push(id, headers["chatgpt-account-id"]!) },
    socket: (url, headers) => {
      calls.push(url)
      expect(headers).toMatchObject({ authorization: "Bearer mock", "chatgpt-account-id": "account" })
      expect(headers["openai-alpha"]).toBeUndefined()
      queueMicrotask(() => socket.dispatchEvent(new Event("open")))
      return socket as unknown as WebSocket
    },
  })
  const result = await create(account, "offer", "", new AbortController().signal, session)
  expect(result.sdp).toBe("answer")
  expect(await result.connect()).toBe(socket as unknown as WebSocket)
  expect(await result.terminate()).toBe(true)
  expect(calls).toEqual(["https://api.openai.com/v1/realtime/calls", "wss://api.openai.com/v1/realtime?call_id=rtc_1", "rtc_1", "account"])
})

test("a rejected standard sideband reports a specific error", async () => {
  const socket = new EventTarget()
  const create = createCodexLiveAdapter({
    prepare: async () => ({ account, sessionVersion: 1 }),
    headers: async () => ({ authorization: "Bearer mock", "chatgpt-account-id": "account" }),
    fetch: async () => { throw new Error("Unexpected AVAS call") },
    standardFetch: Object.assign(async () => new Response("answer", { status: 201, headers: { location: "/v1/realtime/calls/rtc_1" } }), { preconnect: fetch.preconnect }),
    hangup: async () => {},
    socket: () => { queueMicrotask(() => socket.dispatchEvent(new Event("error"))); return socket as WebSocket },
  })
  const call = await create(account, "offer", "", new AbortController().signal, { type: "realtime", model: "gpt-realtime-2.1-mini" })
  await expect(call.connect()).rejects.toBeInstanceOf(StandardRealtimeSidebandError)
  expect(await call.terminate()).toBe(true)
})

test("oversized SDP is cancelled and the termination handle survives", async () => {
  let cancelled = false
  const stream = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024 + 1)) }, cancel() { cancelled = true } })
  const create = createCodexLiveAdapter({
    prepare: async () => ({ account, sessionVersion: 1 }),
    fetch: async () => new Response(stream, { headers: { location: "/v1/live/call" } }),
    headers: async () => ({ authorization: "Bearer test", "chatgpt-account-id": "account" }),
    hangup: async () => {},
    socket: () => { throw new Error("unused") },
  })
  const failure = await create(account, "offer", "", new AbortController().signal).catch(error => error)
  expect(cancelled).toBe(true)
  expect(failure).toBeInstanceOf(CodexLiveError)
  expect(await failure.terminate()).toBe(true)
})
