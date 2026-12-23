import { boundedBody } from "../realtime-body"
import type { ProviderApiKey } from "../../contracts/domain"
import { getCodexCredential, readCodexCredentialSecrets } from "../codex-credentials"
import { refreshCodexCredentialSession } from "./login"

const CODEX_API_ORIGIN = "https://chatgpt.com"
const REQUEST_TIMEOUT_MS = 10_000
export const CODEX_IMAGE_TIMEOUT_MS = 300_000
const IMAGE_GENERATIONS_PATH = "/backend-api/codex/images/generations"

type CodexFetch = typeof fetch

let fetchOverride: CodexFetch | undefined

export interface PreparedCodexAccount {
  account: ProviderApiKey
  sessionVersion: number
}

export class CodexAccountUnavailableError extends Error {
  constructor() { super("Codex account is no longer available.") }
}
function unavailable(): Error { return new CodexAccountUnavailableError() }

function tokenExpired(expiresAt: string | undefined) {
  if (!expiresAt) return false
  const expiry = Date.parse(expiresAt)
  return Number.isFinite(expiry) && expiry <= Date.now()
}

async function currentAccount(account: ProviderApiKey) {
  const current = await getCodexCredential(account.providerId, account.id)
  if (!current || !current.enabled) throw unavailable()
  if (!current.accountId) throw new Error("Codex account identity is unavailable.")
  return current
}

async function currentSession(account: ProviderApiKey, expectedVersion?: number, expectedAccountId?: string) {
  let current = await currentAccount(account)
  if (expectedAccountId && current.accountId !== expectedAccountId) throw new Error("Codex account identity changed.")
  let secrets = await readCodexCredentialSecrets(current.id)
  if (!secrets) throw unavailable()
  if (tokenExpired(secrets.expiresAt)) {
    secrets = await refreshCodexCredentialSession(current.providerId, current.id)
    current = await currentAccount(account)
    if (expectedAccountId && current.accountId !== expectedAccountId) throw new Error("Codex account identity changed.")
  }
  if (expectedVersion !== undefined && secrets.version !== expectedVersion) {
    throw new Error("Codex account changed during model discovery.")
  }
  return { account: current, secrets }
}

/** Obtain fresh credentials for an existing live call without changing accounts. */
export async function codexLiveHeaders(account: ProviderApiKey, expectedAccountId: string, forceRefresh = false) {
  if (forceRefresh) {
    const current = await currentAccount(account)
    if (current.accountId !== expectedAccountId) throw new Error("Codex account identity changed.")
    await refreshCodexCredentialSession(current.providerId, current.id)
  }
  const { account: current, secrets } = await currentSession(account, undefined, expectedAccountId)
  if (current.accountId !== expectedAccountId) throw new Error("Codex account identity changed.")
  return { authorization: `Bearer ${secrets.accessToken}`, "chatgpt-account-id": expectedAccountId }
}

export class CodexLiveHangupError extends Error {
  constructor(readonly status: number) { super("Codex live hangup failed.") }
}

/** CLIProxyAPI's live client forwards hangup to the standard realtime API. */
export async function hangupCodexLiveCall(callId: string, headers: Record<string, string>) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(callId)) throw new Error("Invalid live call ID.")
  const response = await (fetchOverride || globalThis.fetch)(`https://api.openai.com/v1/realtime/calls/${callId}/hangup`, {
    method: "POST", headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), cache: "no-store", redirect: "error",
  })
  // The upstream explicitly reports a session already gone after peer closure.
  // Do not treat generic 404s (e.g. a missing route) as successful termination.
  if (response.status === 404 && response.headers.get("content-type")?.startsWith("application/json")) {
    const body = JSON.parse((await boundedBody(response, 16_384))?.toString() ?? "null") as { error?: { message?: string }; detail?: string } | null
    if ((body?.error?.message ?? body?.detail) === "No session found for the provided call_id") return
  }
  await response.body?.cancel().catch(() => undefined)
  if (!response.ok) throw new CodexLiveHangupError(response.status)
}

function codexUrl(value: string | URL) {
  let url: URL
  try {
    url = new URL(value, CODEX_API_ORIGIN)
  } catch {
    throw new Error("Invalid Codex request URL.")
  }
  if (url.origin !== CODEX_API_ORIGIN || !url.pathname.startsWith("/backend-api/") || url.username || url.password) {
    throw new Error("Codex request URL is not allowed.")
  }
  return url
}

async function send(account: ProviderApiKey, url: URL, init: RequestInit, expectedVersion?: number, beforeDispatch?: () => void, expectedAccountId?: string, onDispatchHeaders?: (headers: Record<string, string>) => void, timeoutMs = REQUEST_TIMEOUT_MS) {
  init.signal?.throwIfAborted()
  const { account: current, secrets } = await currentSession(account, expectedVersion, expectedAccountId)
  if (expectedAccountId && current.accountId !== expectedAccountId) throw unavailable()
  const headers = new Headers(init.headers)
  headers.set("authorization", `Bearer ${secrets.accessToken}`)
  headers.set("accept", headers.get("accept") || "application/json")
  headers.set("chatgpt-account-id", current.accountId!)
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
  try {
    signal.throwIfAborted()
    beforeDispatch?.()
    onDispatchHeaders?.({ authorization: headers.get("authorization")!, "chatgpt-account-id": current.accountId! })
    return await (fetchOverride || globalThis.fetch)(url, { ...init, headers, signal, cache: "no-store" })
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new Error("Codex request timed out.")
    }
    throw new Error("Codex request failed.")
  }
}

/**
 * Make an authenticated request for one workspace-owned Codex account.
 * Session renewal always goes through login's single-flight and
 * compare-and-swap writer. Only idempotent reads may retry once after a 401;
 * callers must not use this behavior for reset-credit consumption.
 */
export async function fetchCodexAccount(
  account: ProviderApiKey,
  input: string | URL,
  init: RequestInit = {},
  expectedVersion?: number,
  beforeDispatch?: () => void,
  expectedAccountId?: string,
  onDispatchHeaders?: (headers: Record<string, string>) => void,
) {
  const url = codexUrl(input)
  const method = (init.method || "GET").toUpperCase()
  const response = await send(account, url, init, expectedVersion, beforeDispatch, expectedAccountId, onDispatchHeaders)
  if (response.status !== 401 || method !== "GET") return response

  await refreshCodexCredentialSession(account.providerId, account.id)
  const current = await currentAccount(account)
  const secrets = await readCodexCredentialSecrets(current.id)
  if (!secrets) throw unavailable()
  // Do not retry with a session that changed after discovery took its snapshot.
  if (expectedVersion !== undefined && secrets.version === expectedVersion) {
    throw new Error("Codex account changed during model discovery.")
  }
  return send(account, url, init, expectedVersion === undefined ? undefined : secrets.version, beforeDispatch, expectedAccountId, onDispatchHeaders)
}

/** Generate images with the selected account. Never replay this POST. */
export function generateCodexImages(account: ProviderApiKey, payload: Record<string, unknown>, signal: AbortSignal) {
  return send(account, codexUrl(IMAGE_GENERATIONS_PATH), {
    method: "POST", redirect: "error", signal,
    headers: { "content-type": "application/json", accept: payload.stream === true ? "text/event-stream" : "application/json", originator: "codex_cli_rs" },
    body: JSON.stringify(payload),
  }, undefined, undefined, account.accountId, undefined, CODEX_IMAGE_TIMEOUT_MS)
}

/** Refresh expired credentials before taking a discovery snapshot. */
export async function prepareCodexAccount(account: ProviderApiKey): Promise<PreparedCodexAccount> {
  const { account: current, secrets } = await currentSession(account)
  return { account: current, sessionVersion: secrets.version }
}

/** Read the latest public account state and secret revision without exposing secrets. */
export async function readCodexAccountRevision(account: ProviderApiKey): Promise<PreparedCodexAccount> {
  const current = await getCodexCredential(account.providerId, account.id)
  if (!current) throw unavailable()
  const secrets = await readCodexCredentialSecrets(current.id)
  if (!secrets) throw unavailable()
  return { account: current, sessionVersion: secrets.version }
}

export function setCodexUpstreamFetchForTests(fetch?: CodexFetch) {
  fetchOverride = fetch
}
