import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test"

const lookup = jest.fn(async () => [
  { address: "8.8.8.8", family: 4 },
])
mock.module("node:dns/promises", () => ({ lookup }))
const transport = await import("./transport")

const peerUrl = "https://sync-peer.example.com/api/link/push"

beforeEach(() => {
  lookup.mockReset()
  lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }])
})

afterEach(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
})

test("accepts only canonical HTTPS origins on port 443", () => {
  expect(transport.validateOrigin("https://Peer.Example.com:443/")).toBe("https://peer.example.com")
  expect(transport.validateOrigin("https://[2606:4700:4700::1111]")).toBe("https://[2606:4700:4700::1111]")

  for (const origin of [
    "http://peer.example.com",
    "https://user@peer.example.com",
    "https://peer.example.com:444",
    "https://peer.example.com/path",
    "https://peer.example.com/?query=1",
    "https://peer.example.com/#fragment",
    "https://localhost",
    "https://peer.local",
    "https://127.0.0.1",
    "https://[::1]",
    " https://peer.example.com",
    "https:\\peer.example.com",
  ]) {
    expect(() => transport.validateOrigin(origin)).toThrow("SYNC_ORIGIN_INVALID")
  }
})

test("pins each outbound HTTPS request to its checked address and retains TLS hostname validation", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{\"ok\":true}", {
    headers: { "content-type": "application/json" },
  }))
  const response = await transport.postPeer(new Request(peerUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "x-link-id": "link" },
    body: "{}",
  }))

  expect(await response.text()).toBe("{\"ok\":true}")
  expect(lookup).toHaveBeenCalledWith("sync-peer.example.com", { all: true, verbatim: true })
  expect(fetch).toHaveBeenCalledTimes(1)
  const [target, init] = fetch.mock.calls[0]!
  expect(target).toBeInstanceOf(URL)
  expect((target as URL).hostname).toBe("8.8.8.8")
  expect((target as URL).pathname).toBe("/api/link/push")
  const headers = new Headers(init?.headers)
  expect(headers.get("host")).toBe("sync-peer.example.com")
  expect(headers.get("x-link-id")).toBe("link")
  const options = init as RequestInit & { keepalive?: boolean; tls?: { serverName?: string; rejectUnauthorized?: boolean } }
  expect(options.keepalive).toBe(false)
  expect(options.redirect).toBe("error")
  expect(options.tls).toEqual({ serverName: "sync-peer.example.com", rejectUnauthorized: true })
})

test("rejects mixed public and private DNS answers before opening a connection", async () => {
  lookup.mockResolvedValue([
    { address: "8.8.8.8", family: 4 },
    { address: "10.0.0.9", family: 4 },
  ])
  const fetch = jest.spyOn(globalThis, "fetch")

  await expect(transport.postPeer(new Request(peerUrl, { method: "POST", body: "{}" }))).rejects.toThrow("SYNC_DNS_NON_PUBLIC")
  expect(fetch).not.toHaveBeenCalled()
})

test("pins a public IPv6 DNS answer and rejects unique local IPv6", async () => {
  lookup.mockResolvedValue([{ address: "2606:4700:4700::1111", family: 6 }])
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"))
  await transport.postPeer(new Request(peerUrl, { method: "POST", body: "{}" }))
  expect((fetch.mock.calls[0]![0] as URL).hostname).toBe("[2606:4700:4700::1111]")

  jest.restoreAllMocks()
  lookup.mockResolvedValue([{ address: "fd00::1", family: 6 }])
  const deniedFetch = jest.spyOn(globalThis, "fetch")
  await expect(transport.postPeer(new Request(peerUrl, { method: "POST", body: "{}" }))).rejects.toThrow("SYNC_DNS_NON_PUBLIC")
  expect(deniedFetch).not.toHaveBeenCalled()
})

test("enforces the request and response body limits", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new Uint8Array(1024 * 1024 + 1)))
  const oversizedRequest = new Request(peerUrl, { method: "POST", body: new Uint8Array(1024 * 1024 + 1) })
  await expect(transport.postPeer(oversizedRequest)).rejects.toThrow("SYNC_BODY_TOO_LARGE")
  expect(lookup).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()

  await expect(transport.postPeer(new Request(peerUrl, { method: "POST", body: "{}" }))).rejects.toThrow("SYNC_BODY_TOO_LARGE")
})

test("propagates aborts and enforces the 30 second request deadline", async () => {
  let markStarted!: (signal: AbortSignal) => void
  const started = new Promise<AbortSignal>(resolve => { markStarted = resolve })
  const waitForAbort = ((_input: RequestInfo | URL, init?: RequestInit) => {
    markStarted(init!.signal!)
    return new Promise<Response>(() => {})
  }) as unknown as typeof fetch
  jest.spyOn(globalThis, "fetch").mockImplementation(waitForAbort)
  const controller = new AbortController()
  const abortedRequest = new Request(peerUrl, { method: "POST", body: "{}", signal: controller.signal })
  const aborted = transport.postPeer(abortedRequest)
  await started
  controller.abort()
  await expect(aborted).rejects.toThrow("SYNC_ABORTED")

  jest.restoreAllMocks()
  let markTimedFetch!: () => void
  const timedFetchStarted = new Promise<void>(resolve => { markTimedFetch = resolve })
  const waitForTimeout = (() => {
    markTimedFetch()
    return new Promise<Response>(() => {})
  }) as unknown as typeof fetch
  jest.spyOn(globalThis, "fetch").mockImplementation(waitForTimeout)
  jest.useFakeTimers()
  const timed = transport.postPeer(new Request(peerUrl, { method: "POST", body: "{}" }))
  await timedFetchStarted
  jest.advanceTimersByTime(30_000)
  await expect(timed).rejects.toThrow("SYNC_TIMEOUT")
})

test("does not forward redirects or request paths outside the peer protocol", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 302, headers: { location: "https://other.example.com" } }))
  await expect(transport.postPeer(new Request("https://sync-peer.example.com/api/link/push?next=/", { method: "POST", body: "{}" }))).rejects.toThrow("SYNC_REQUEST_INVALID")
  await expect(transport.postPeer(new Request("https://sync-peer.example.com/proxy", { method: "POST", body: "{}" }))).rejects.toThrow("SYNC_REQUEST_INVALID")
  expect(fetch).not.toHaveBeenCalled()
  await expect(transport.postPeer(new Request(peerUrl, { method: "POST", body: "{}" }))).rejects.toThrow("SYNC_REDIRECT")
})

test("a lost response never replays the same signed request against a second address", async () => {
  lookup.mockResolvedValue([{ address: "1.1.1.1", family: 4 }, { address: "8.8.8.8", family: 4 }])
  const send = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("connection closed"))
  await expect(transport.postPeer(new Request(peerUrl, { method: "POST", body: "{}" }))).rejects.toThrow("SYNC_PEER_UNAVAILABLE")
  expect(send).toHaveBeenCalledTimes(1)
  send.mockResolvedValueOnce(new Response("ok")).mockResolvedValueOnce(new Response("ok"))
  await transport.postPeer(new Request(peerUrl, { method: "POST", body: "{}" }))
  await transport.postPeer(new Request(peerUrl, { method: "POST", body: "{}" }))
  const hosts = send.mock.calls.map(([url]) => (url as URL).hostname)
  expect(hosts[1]).not.toBe(hosts[0]!)
  expect(hosts[2]).toBe(hosts[1]!)
  expect(lookup).toHaveBeenCalledTimes(3)
})
