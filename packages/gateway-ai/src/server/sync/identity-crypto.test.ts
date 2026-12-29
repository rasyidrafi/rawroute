import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { consumeNonce, signRequest, signResponse, verifyRequest, verifyResponse } from "./crypto"
import { fingerprint, identity, openSecret, sealSecret } from "./identity"

let database: Database
let directory: string
let previousSqlitePath: string | undefined

beforeEach(() => {
  previousSqlitePath = process.env.SQLITE_PATH
  directory = mkdtempSync(join(tmpdir(), "rawroute-sync-"))
  const databasePath = join(directory, "rawroute.sqlite")
  process.env.SQLITE_PATH = databasePath
  database = new Database(databasePath)
  database.run("CREATE TABLE sync_identity (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), nodeId TEXT NOT NULL, privateKey TEXT NOT NULL, publicKey TEXT NOT NULL)")
  database.run("CREATE TABLE sync_nonces (linkId TEXT NOT NULL, nonce TEXT NOT NULL, expiresAt TEXT NOT NULL, PRIMARY KEY (linkId, nonce))")
})

afterEach(() => {
  database.close()
  if (previousSqlitePath === undefined) delete process.env.SQLITE_PATH
  else process.env.SQLITE_PATH = previousSqlitePath
  rmSync(directory, { recursive: true, force: true })
})

test("identity stays stable in SQLite and stores its Ed25519 private key sealed", () => {
  const first = identity(database)
  const second = identity(database)
  const stored = database.query<{ privateKey: string }, []>("SELECT privateKey FROM sync_identity WHERE singleton = 1").get()!

  expect(second).toEqual(first)
  expect(stored.privateKey).not.toBe(first.privateKey)
  expect(openSecret(stored.privateKey)).toBe(first.privateKey)
  expect(fingerprint(first.publicKey)).toMatch(/^[a-f0-9]{64}$/)
})

test("in-memory SQLite uses a process-local ephemeral key without creating a sidecar", () => {
  database.close()
  process.env.SQLITE_PATH = ":memory:"
  database = new Database(":memory:")
  database.run("CREATE TABLE sync_identity (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), nodeId TEXT NOT NULL, privateKey TEXT NOT NULL, publicKey TEXT NOT NULL)")

  const first = identity(database)
  expect(identity(database)).toEqual(first)
  expect(openSecret(sealSecret("ephemeral"))).toBe("ephemeral")
  expect(existsSync(join(directory, "rawroute.sqlite.sync-key"))).toBe(false)
})

test("sealed secrets authenticate ciphertext and reject tampering", () => {
  const sealed = sealSecret("local-signing-secret")
  expect(openSecret(sealed)).toBe("local-signing-secret")
  expect(openSecret(sealSecret(""))).toBe("")
  const start = sealed.lastIndexOf(".") + 1
  const changed = sealed[start] === "A" ? "B" : "A"
  expect(() => openSecret(sealed.slice(0, start) + changed + sealed.slice(start + 1))).toThrow("SYNC_SECRET_OPEN_FAILED")
})

test("RFC 9421 request signatures bind method, path, digest and link without signing the proxy authority", () => {
  const local = identity(database)
  const body = JSON.stringify({ protocolVersion: 1, runId: "run-1" })
  const headers = signRequest("https://public.example/api/link/push", "link-123", body, local.privateKey)
  const request = new Request("http://internal-proxy/api/link/push", { method: "POST", headers, body })

  const verified = verifyRequest(request, body, local.publicKey, "link-123")
  expect(verified.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(Date.parse(verified.expiresAt)).toBeGreaterThan(Date.now())
  consumeNonce(database, "link-123", verified.nonce, verified.expiresAt)
  expect(() => consumeNonce(database, "link-123", verified.nonce, verified.expiresAt)).toThrow("SYNC_NONCE_REPLAY")
  expect(() => verifyRequest(request, `${body} `, local.publicKey, "link-123")).toThrow("SYNC_SIGNATURE_DIGEST_INVALID")
  expect(() => verifyRequest(request, body, local.publicKey, "other-link")).toThrow("SYNC_SIGNATURE_LINK_INVALID")
  expect(() => verifyRequest(new Request("http://internal-proxy/api/link/pull", { method: "POST", headers, body }), body, local.publicKey, "link-123")).toThrow("SYNC_SIGNATURE_INVALID")
})

test("RFC 9421 response signatures bind status, body and the signed request nonce", () => {
  const local = identity(database)
  const requestBody = "request body"
  const request = new Request("https://public.example/api/link/manifest", {
    method: "POST",
    headers: signRequest("https://public.example/api/link/manifest", "link-456", requestBody, local.privateKey),
    body: requestBody,
  })
  const responseBody = JSON.stringify({ ok: true })
  const responseHeaders = signResponse(request, 200, responseBody, local.privateKey)
  const response = new Response(responseBody, { status: 200, headers: responseHeaders })

  const verified = verifyResponse(request, response, responseBody, local.publicKey)
  expect(verified.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(verified.nonce).not.toBe(verifyRequest(request, requestBody, local.publicKey, "link-456").nonce)
  expect(() => verifyResponse(request, response, "changed", local.publicKey, "link-456")).toThrow("SYNC_SIGNATURE_DIGEST_INVALID")
  expect(() => verifyResponse(request, new Response(responseBody, { status: 201, headers: responseHeaders }), responseBody, local.publicKey, "link-456")).toThrow("SYNC_SIGNATURE_INVALID")
})
