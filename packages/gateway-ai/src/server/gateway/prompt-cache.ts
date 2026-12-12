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
  // Explicit client/provider policy wins, including invalid values for upstream validation.
  if (Object.hasOwn(payload, "prompt_cache_key")) return payload
  const key = sessionPromptCacheScope(headers, workspaceId, gatewayKeyId)
  return key ? { ...payload, prompt_cache_key: key } : payload
}

// Codex routes prefix-cache lookups by Session-Id. A shared opening message
// is only a routing hint and must never grant access to replay state.
export function codexCacheSession(payload: Record<string, unknown>, headers: Headers, workspaceId: string, gatewayKeyId: string) {
  const key = payload.prompt_cache_key
  if (typeof key === "string" && /^[\x21-\x7e]{1,512}$/.test(key)) return key
  const session = sessionPromptCacheScope(headers, workspaceId, gatewayKeyId)
  if (session) return session

  const metadata = payload.metadata as Record<string, unknown> | undefined
  const user = metadata?.user_id
  const claudeSession = typeof user === "string" ? user.match(/_session_([\w-]+)$/)?.[1] : undefined
  const id = [
    headers.get("x-claude-code-session-id"), payload.session_id, payload.conversation_id,
    metadata?.session_id, metadata?.conversation_id, claudeSession,
  ]
    .find((value): value is string => typeof value === "string" && !!value.trim() && value.length <= 512)
  const hash = createHash("sha256").update(JSON.stringify(["rawroute:codex-cache:v1", workspaceId, gatewayKeyId]))
  if (id) return hash.update(JSON.stringify(["session", id.trim()])).digest("hex")

  const input = payload.input
  const content = typeof input === "string" ? input : Array.isArray(input) ? input.find(item => item?.role === "user")?.content : undefined
  const root = typeof content === "string" ? content : Array.isArray(content) ? content.find(part => typeof part?.text === "string")?.text : undefined
  if (!root) return undefined
  const instructions = typeof payload.instructions === "string" ? payload.instructions.slice(0, 50) : ""
  return hash.update(JSON.stringify(["user", instructions, root])).digest("hex")
}
