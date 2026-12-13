import { codexCacheHint, codexPromptCacheKey, codexSessionHint, withPromptCacheKey } from "@zenmux/rosetta-ai/rawroute"
import { createHash } from "node:crypto"

function identity(headers: Headers, names: string[]) {
  for (const name of names) {
    const value = headers.get(name)?.trim()
    if (value && value.length <= 512) return value
  }
  return undefined
}

export function sessionPromptCacheScope(headers: Headers, workspaceId: string, gatewayKeyId: string) {
  const session = identity(headers, ["session-id", "session_id", "x-session-id", "x-conversation-id", "thread-id", "x-thread-id"])
  if (!session) return undefined
  const branch = identity(headers, ["x-claude-code-agent-id", "x-slot-session-id", "x-thread-id", "thread-id"])
  // Consumer identity is stable across fallback attempts and distinct across shared workspaces.
  return createHash("sha256").update(JSON.stringify(["rawroute:prompt-cache:v1", workspaceId, gatewayKeyId, session, branch ?? null])).digest("hex")
}

export function withSessionPromptCacheKey(payload: Record<string, unknown>, headers: Headers, workspaceId: string, gatewayKeyId: string) {
  return withPromptCacheKey(payload, sessionPromptCacheScope(headers, workspaceId, gatewayKeyId))
}

// Codex routes prefix-cache lookups by Session-Id. A shared opening message
// is only a routing hint and must never grant access to replay state.
export function codexCacheSession(payload: Record<string, unknown>, headers: Headers, workspaceId: string, gatewayKeyId: string, sessionHint?: string) {
  const key = codexPromptCacheKey(payload)
  if (key) return key
  const session = sessionPromptCacheScope(headers, workspaceId, gatewayKeyId)
  if (session) return session

  const id = identity(headers, ["x-claude-code-session-id"]) || sessionHint || codexSessionHint(payload)
  const hash = createHash("sha256").update(JSON.stringify(["rawroute:codex-cache:v1", workspaceId, gatewayKeyId]))
  if (id) return hash.update(JSON.stringify(["session", id.trim()])).digest("hex")

  const hint = codexCacheHint(payload)
  return hint ? hash.update(JSON.stringify(hint)).digest("hex") : undefined
}
