import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto"
import type { Database } from "bun:sqlite"

const signatureLabel = "sig1"
const algorithm = "ed25519"
const clockToleranceSeconds = 300
const requestComponents = '"@method" "@path" "content-digest" "x-rawroute-link-id"'
const responseComponents = '"@method";req "@path";req "@status" "content-digest" "x-rawroute-link-id" "x-rawroute-request-nonce"'

interface ParsedInput {
  created: number
  expires: number
  nonce: string
  params: string
}

function fail(code: string): never { throw new Error(code) }

function nonce() { return randomBytes(32).toString("base64url") }

function validLinkId(value: string): boolean { return /^[A-Za-z0-9._~-]{1,128}$/.test(value) }

function canonicalPath(value: string) {
  let url: URL
  try { url = new URL(value) } catch { return fail("SYNC_SIGNATURE_URL_INVALID") }
  if (url.search || url.hash || url.username || url.password || !url.hostname || !url.pathname.startsWith("/")) return fail("SYNC_SIGNATURE_URL_INVALID")
  return url.pathname
}

function contentDigest(body: string) {
  return `sha-256=:${createHash("sha256").update(body, "utf8").digest("base64")}:`
}

function paramsFor(components: string, created: number, expires: number, requestNonce: string) {
  return `(${components});created=${created};expires=${expires};nonce="${requestNonce}";alg="${algorithm}"`
}

function signatureInput(params: string) { return `${signatureLabel}=${params}` }

function parseInput(value: string | null, components: string): ParsedInput {
  if (!value) return fail("SYNC_SIGNATURE_INPUT_INVALID")
  const expected = `\\(${components}\\)`
  const match = new RegExp(`^${signatureLabel}=${expected};created=([0-9]{1,15});expires=([0-9]{1,15});nonce="([A-Za-z0-9_-]{43})";alg="${algorithm}"$`).exec(value)
  if (!match) return fail("SYNC_SIGNATURE_INPUT_INVALID")
  const created = Number(match[1])
  const expires = Number(match[2])
  const requestNonce = match[3]!
  if (!Number.isSafeInteger(created) || !Number.isSafeInteger(expires) || expires <= created || expires - created > clockToleranceSeconds) return fail("SYNC_SIGNATURE_TIME_INVALID")
  return { created, expires, nonce: requestNonce, params: value.slice(signatureLabel.length + 1) }
}

function validateTime(input: ParsedInput, now = Math.floor(Date.now() / 1000)) {
  if (input.created > now + clockToleranceSeconds || input.created < now - clockToleranceSeconds || input.expires < now - clockToleranceSeconds) return fail("SYNC_SIGNATURE_TIME_INVALID")
}

function privateSigningKey(value: string) {
  try {
    const der = Buffer.from(value, "base64")
    if (!der.byteLength || der.toString("base64") !== value) throw new Error("invalid key")
    const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" })
    if (key.asymmetricKeyType !== "ed25519") throw new Error("invalid key")
    return key
  } catch { return fail("SYNC_SIGNATURE_KEY_INVALID") }
}

function publicVerifyingKey(value: string) {
  try {
    const der = Buffer.from(value, "base64")
    if (!der.byteLength || der.toString("base64") !== value) throw new Error("invalid key")
    const key = createPublicKey({ key: der, format: "der", type: "spki" })
    if (key.asymmetricKeyType !== "ed25519") throw new Error("invalid key")
    return key
  } catch { return fail("SYNC_SIGNATURE_KEY_INVALID") }
}

function signatureBase(lines: readonly string[], params: string) {
  return Buffer.from([...lines, `"@signature-params": ${params}`].join("\n"), "utf8")
}

function signedBytes(headers: Headers) {
  const value = headers.get("signature")
  const match = value && /^sig1=:([A-Za-z0-9+/]+={0,2}):$/.exec(value)
  if (!match) return fail("SYNC_SIGNATURE_INVALID")
  const bytes = Buffer.from(match[1]!, "base64")
  if (bytes.byteLength !== 64 || bytes.toString("base64") !== match[1]) return fail("SYNC_SIGNATURE_INVALID")
  return bytes
}

function checkedDigest(headers: Headers, body: string) {
  const actual = headers.get("content-digest")
  const expected = contentDigest(body)
  if (actual !== expected) return fail("SYNC_SIGNATURE_DIGEST_INVALID")
  return expected
}

function requestLinkId(headers: Headers) {
  const value = headers.get("x-rawroute-link-id")
  if (!value || !validLinkId(value)) return fail("SYNC_SIGNATURE_LINK_INVALID")
  return value
}

function signedRequestNonce(request: Request) {
  if (request.method !== "POST") return fail("SYNC_SIGNATURE_METHOD_INVALID")
  const input = parseInput(request.headers.get("signature-input"), requestComponents)
  return { input, linkId: requestLinkId(request.headers), path: canonicalPath(request.url) }
}

export function signRequest(url: string, linkId: string, body: string, privateKey: string): Headers {
  if (!validLinkId(linkId)) fail("SYNC_SIGNATURE_LINK_INVALID")
  const path = canonicalPath(url)
  const created = Math.floor(Date.now() / 1000)
  const expires = created + clockToleranceSeconds
  const requestNonce = nonce()
  const params = paramsFor(requestComponents, created, expires, requestNonce)
  const digest = contentDigest(body)
  const base = signatureBase([
    `"@method": POST`,
    `"@path": ${path}`,
    `"content-digest": ${digest}`,
    `"x-rawroute-link-id": ${linkId}`,
  ], params)
  let bytes: Buffer
  try { bytes = sign(null, base, privateSigningKey(privateKey)) } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYNC_")) throw error
    return fail("SYNC_SIGNATURE_CREATE_FAILED")
  }
  return new Headers({
    "content-digest": digest,
    "signature-input": signatureInput(params),
    signature: `sig1=:${bytes.toString("base64")}:`,
    "x-rawroute-link-id": linkId,
  })
}

export function verifyRequest(request: Request, body: string, publicKey: string, linkId: string): { nonce: string; expiresAt: string } {
  if (!validLinkId(linkId)) fail("SYNC_SIGNATURE_LINK_INVALID")
  const { input, linkId: signedLinkId, path } = signedRequestNonce(request)
  if (signedLinkId !== linkId) fail("SYNC_SIGNATURE_LINK_INVALID")
  validateTime(input)
  const digest = checkedDigest(request.headers, body)
  const base = signatureBase([
    `"@method": ${request.method}`,
    `"@path": ${path}`,
    `"content-digest": ${digest}`,
    `"x-rawroute-link-id": ${signedLinkId}`,
  ], input.params)
  let valid = false
  try { valid = verify(null, base, publicVerifyingKey(publicKey), signedBytes(request.headers)) } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYNC_")) throw error
    return fail("SYNC_SIGNATURE_INVALID")
  }
  if (!valid) fail("SYNC_SIGNATURE_INVALID")
  return { nonce: input.nonce, expiresAt: new Date((input.expires + clockToleranceSeconds) * 1000).toISOString() }
}

export function signResponse(request: Request, status: number, body: string, privateKey: string): Headers {
  if (!Number.isSafeInteger(status) || status < 200 || status > 599) fail("SYNC_SIGNATURE_STATUS_INVALID")
  const { input: requestInput, linkId, path } = signedRequestNonce(request)
  const created = Math.floor(Date.now() / 1000)
  const expires = created + clockToleranceSeconds
  const responseNonce = nonce()
  const params = paramsFor(responseComponents, created, expires, responseNonce)
  const digest = contentDigest(body)
  const base = signatureBase([
    `"@method";req: ${request.method}`,
    `"@path";req: ${path}`,
    `"@status": ${status}`,
    `"content-digest": ${digest}`,
    `"x-rawroute-link-id": ${linkId}`,
    `"x-rawroute-request-nonce": ${requestInput.nonce}`,
  ], params)
  let bytes: Buffer
  try { bytes = sign(null, base, privateSigningKey(privateKey)) } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYNC_")) throw error
    return fail("SYNC_SIGNATURE_CREATE_FAILED")
  }
  return new Headers({
    "content-digest": digest,
    "signature-input": signatureInput(params),
    signature: `sig1=:${bytes.toString("base64")}:`,
    "x-rawroute-link-id": linkId,
    "x-rawroute-request-nonce": requestInput.nonce,
  })
}

export function verifyResponse(request: Request, response: Response, body: string, publicKey: string, linkId = requestLinkId(request.headers)): { nonce: string; expiresAt: string } {
  if (!validLinkId(linkId)) fail("SYNC_SIGNATURE_LINK_INVALID")
  const { input: requestInput, linkId: requestId, path } = signedRequestNonce(request)
  if (requestId !== linkId || response.headers.get("x-rawroute-link-id") !== linkId || response.headers.get("x-rawroute-request-nonce") !== requestInput.nonce) fail("SYNC_SIGNATURE_LINK_INVALID")
  const input = parseInput(response.headers.get("signature-input"), responseComponents)
  validateTime(input)
  const digest = checkedDigest(response.headers, body)
  const base = signatureBase([
    `"@method";req: ${request.method}`,
    `"@path";req: ${path}`,
    `"@status": ${response.status}`,
    `"content-digest": ${digest}`,
    `"x-rawroute-link-id": ${linkId}`,
    `"x-rawroute-request-nonce": ${requestInput.nonce}`,
  ], input.params)
  let valid = false
  try { valid = verify(null, base, publicVerifyingKey(publicKey), signedBytes(response.headers)) } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYNC_")) throw error
    return fail("SYNC_SIGNATURE_INVALID")
  }
  if (!valid) fail("SYNC_SIGNATURE_INVALID")
  return { nonce: input.nonce, expiresAt: new Date((input.expires + clockToleranceSeconds) * 1000).toISOString() }
}

export function consumeNonce(database: Database, linkId: string, requestNonce: string, expiresAt: string): void {
  if (!validLinkId(linkId) || !/^[A-Za-z0-9_-]{43}$/.test(requestNonce)) fail("SYNC_NONCE_INVALID")
  const expires = Date.parse(expiresAt)
  if (!Number.isFinite(expires) || new Date(expires).toISOString() !== expiresAt || expires <= Date.now()) fail("SYNC_NONCE_EXPIRED")
  try {
    database.run("DELETE FROM sync_nonces WHERE expiresAt <= ?", [new Date().toISOString()])
    const result = database.query("INSERT OR IGNORE INTO sync_nonces (linkId, nonce, expiresAt) VALUES (?, ?, ?)").run(linkId, requestNonce, expiresAt)
    if (result.changes !== 1) fail("SYNC_NONCE_REPLAY")
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYNC_NONCE_")) throw error
    fail("SYNC_NONCE_STORAGE_FAILED")
  }
}
