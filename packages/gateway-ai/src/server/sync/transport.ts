import { lookup } from "node:dns/promises"
import { isIP } from "node:net"

const requestTimeoutMs = 30_000
const maxBodyBytes = 1024 * 1024
const peerPath = /^\/api\/link\/(?:pair|manifest|push|pull|revoke)$/

type Address = { address: string; family: number }

function fail(code: string): Error {
  return new Error(code)
}

function parseIPv6(address: string): number[] | undefined {
  let value = address.toLowerCase()
  const tail = value.match(/(?:^|:)(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (tail) {
    const octets = tail[1].split(".").map(Number)
    if (octets.some(octet => octet > 255)) return undefined
    const high = ((octets[0] << 8) | octets[1]).toString(16)
    const low = ((octets[2] << 8) | octets[3]).toString(16)
    value = value.slice(0, -tail[1].length) + high + ":" + low
  }

  const halves = value.split("::")
  if (halves.length > 2) return undefined
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  if (halves.length === 1 && left.length !== 8) return undefined
  const zeroCount = 8 - left.length - right.length
  if (halves.length === 2 && zeroCount < 1) return undefined
  const groups = [...left, ...Array(halves.length === 2 ? zeroCount : 0).fill("0"), ...right]
  if (groups.length !== 8 || groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return undefined
  return groups.map(group => Number.parseInt(group, 16))
}

function inIPv4Range(address: string, network: string, prefix: number): boolean {
  const ip = address.split(".").map(Number)
  const base = network.split(".").map(Number)
  const ipValue = (((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0)
  const baseValue = (((base[0] << 24) | (base[1] << 16) | (base[2] << 8) | base[3]) >>> 0)
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return (ipValue & mask) === (baseValue & mask)
}

function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) {
    const blocked: [string, number][] = [
      ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
      ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
      ["192.31.196.0", 24], ["192.52.193.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
      ["192.175.48.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
      ["224.0.0.0", 4], ["240.0.0.0", 4],
    ]
    return !blocked.some(([network, prefix]) => inIPv4Range(address, network, prefix))
  }
  if (family !== 6) return false

  const groups = parseIPv6(address)
  if (!groups) return false
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) return false
  if ((groups[0] & 0xe000) !== 0x2000) return false
  if (groups[0] === 0x2001 && groups[1] <= 0x01ff) return false
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false
  if (groups[0] === 0x2002) return false
  if (groups[0] === 0x3fff && groups[1] <= 0x0fff) return false
  return true
}

function hostnameOf(url: URL): string {
  return url.hostname.startsWith("[") && url.hostname.endsWith("]")
    ? url.hostname.slice(1, -1)
    : url.hostname
}

function validDnsName(hostname: string): boolean {
  if (hostname.length > 253 || hostname.endsWith(".")) return false
  if (["localhost", "local", "internal", "lan", "home", "test", "invalid"].includes(hostname)) return false
  if ([".localhost", ".local", ".internal", ".lan", ".home"].some(suffix => hostname.endsWith(suffix))) return false
  const labels = hostname.split(".")
  return labels.length >= 2 && labels.every(label => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
}

export function validateOrigin(origin: string): string {
  if (typeof origin !== "string" || origin.length > 512 || origin.trim() !== origin || /[\\\u0000-\u0020\u007f]/.test(origin)) {
    throw fail("SYNC_ORIGIN_INVALID")
  }
  if (!/^https:\/\/[^/?#]+\/?$/i.test(origin)) throw fail("SYNC_ORIGIN_INVALID")

  let url: URL
  try {
    url = new URL(origin)
  } catch {
    throw fail("SYNC_ORIGIN_INVALID")
  }
  const hostname = hostnameOf(url).toLowerCase()
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" || (url.port && url.port !== "443")) {
    throw fail("SYNC_ORIGIN_INVALID")
  }
  if (isIP(hostname)) {
    if (!isPublicAddress(hostname)) throw fail("SYNC_ORIGIN_INVALID")
  } else if (!validDnsName(hostname)) {
    throw fail("SYNC_ORIGIN_INVALID")
  }
  return `https://${url.host.toLowerCase()}`
}

function abortError(timedOut: boolean): Error {
  return fail(timedOut ? "SYNC_TIMEOUT" : "SYNC_ABORTED")
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, onAbort: () => Error): Promise<T> {
  if (signal.aborted) return Promise.reject(onAbort())
  return new Promise<T>((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener("abort", aborted)
      reject(onAbort())
    }
    const finish = () => signal.removeEventListener("abort", aborted)
    signal.addEventListener("abort", aborted, { once: true })
    promise.then(value => { finish(); resolve(value) }, error => { finish(); reject(error) })
  })
}

async function readBounded(body: ReadableStream<Uint8Array> | null, signal: AbortSignal, onAbort: () => Error): Promise<Uint8Array> {
  if (!body) return new Uint8Array()
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const part = await raceAbort(reader.read(), signal, onAbort)
      if (part.done) break
      size += part.value.byteLength
      if (size > maxBodyBytes) {
        void reader.cancel().catch(() => {})
        throw fail("SYNC_BODY_TOO_LARGE")
      }
      chunks.push(part.value)
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }

  const result = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

function requestHeaders(request: Request, host: string): Headers {
  const headers = new Headers(request.headers)
  const connectionTokens = (headers.get("connection") ?? "").split(",").map(value => value.trim().toLowerCase())
  for (const name of ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "content-length", "host", ...connectionTokens]) {
    if (name) headers.delete(name)
  }
  headers.set("host", host)
  return headers
}

function bodyBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

async function resolvePublicAddresses(hostname: string, signal: AbortSignal, onAbort: () => Error): Promise<string[]> {
  if (isIP(hostname)) {
    if (!isPublicAddress(hostname)) throw fail("SYNC_DNS_NON_PUBLIC")
    return [hostname]
  }

  let answers: Address[]
  try {
    answers = await raceAbort(lookup(hostname, { all: true, verbatim: true }), signal, onAbort)
  } catch (error) {
    if (signal.aborted) throw onAbort()
    if (error instanceof Error && error.message.startsWith("SYNC_")) throw error
    throw fail("SYNC_DNS_FAILED")
  }
  if (!answers.length || answers.some(answer => !isPublicAddress(answer.address))) throw fail("SYNC_DNS_NON_PUBLIC")
  return [...new Set(answers.map(answer => answer.address))]
}

function pinnedUrl(url: URL, address: string): URL {
  const target = new URL(url)
  target.hostname = isIP(address) === 6 ? `[${address}]` : address
  return target
}

let preferred: { origin: string; address: string } | undefined

export async function postPeer(request: Request): Promise<Response> {
  const original = new URL(request.url)
  const origin = validateOrigin(original.origin)
  if (request.method !== "POST" || original.origin !== origin || !peerPath.test(original.pathname) || original.search || original.hash) {
    throw fail("SYNC_REQUEST_INVALID")
  }

  const controller = new AbortController()
  let timedOut = false
  const parentAbort = () => controller.abort()
  if (request.signal.aborted) throw fail("SYNC_ABORTED")
  request.signal.addEventListener("abort", parentAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, requestTimeoutMs)
  const signal = controller.signal
  const onAbort = () => abortError(timedOut)
  let alternate: string | undefined

  try {
    const contentLength = request.headers.get("content-length")
    if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maxBodyBytes) throw fail("SYNC_BODY_TOO_LARGE")
    const body = await readBounded(request.body, signal, onAbort)
    const hostname = hostnameOf(original)
    const addresses = await resolvePublicAddresses(hostname, signal, onAbort)
    const hostHeader = original.host
    // A socket failure may follow a successful commit. Never resend the same
    // signed nonce on another connection; the next run signs a fresh request.
    const selected = preferred?.origin === origin ? addresses.indexOf(preferred.address) : -1
    const index = Math.max(0, selected)
    const address = addresses[index]!
    alternate = addresses[(index + 1) % addresses.length]
    if (signal.aborted) throw onAbort()
    const response = await raceAbort(fetch(pinnedUrl(original, address), {
      method: "POST",
      headers: requestHeaders(request, hostHeader),
      body: body.byteLength ? bodyBuffer(body) : undefined,
      redirect: "error",
      keepalive: false,
      signal,
      tls: { serverName: hostname, rejectUnauthorized: true },
    }), signal, onAbort)
    if (response.status >= 300 && response.status < 400) throw fail("SYNC_REDIRECT")
    const responseLength = response.headers.get("content-length")
    if (responseLength && /^\d+$/.test(responseLength) && Number(responseLength) > maxBodyBytes) {
      void response.body?.cancel().catch(() => {})
      throw fail("SYNC_BODY_TOO_LARGE")
    }
    const responseBody = await readBounded(response.body, signal, onAbort)
    preferred = { origin, address: response.status >= 500 ? alternate! : address }
    const headers = new Headers(response.headers)
    for (const name of ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "content-encoding", "content-length"]) headers.delete(name)
    return new Response(responseBody.byteLength ? bodyBuffer(responseBody) : null, { status: response.status, headers })
  } catch (error) {
    if (alternate && !request.signal.aborted) preferred = { origin, address: alternate }
    if (signal.aborted) throw onAbort()
    if (error instanceof Error && error.message.startsWith("SYNC_")) throw error
    throw fail("SYNC_PEER_UNAVAILABLE")
  } finally {
    clearTimeout(timer)
    request.signal.removeEventListener("abort", parentAbort)
  }
}
