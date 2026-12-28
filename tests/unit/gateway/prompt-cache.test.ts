import { expect, test } from "bun:test"
import { codexCacheSession, sessionPromptCacheScope } from "../../../packages/gateway-ai/src/server/gateway/prompt-cache"

test("session cache keys survive appended turns and separate consumers and branches", () => {
  const headers = new Headers({ "X-Session-Id": "conversation-1" })
  const first = sessionPromptCacheScope(headers, "consumer", "key-1")
  expect(first).toMatch(/^[a-f0-9]{64}$/)
  for (const [workspace, key] of [["other", "key-1"], ["consumer", "key-2"]] as const) {
    expect(sessionPromptCacheScope(headers, workspace, key)).not.toBe(first)
  }
  for (const identity of [new Headers({ "x-session-id": "conversation-2" }), new Headers({ "x-session-id": "conversation-1", "x-claude-code-agent-id": "child" })]) {
    expect(sessionPromptCacheScope(identity, "consumer", "key-1")).not.toBe(first)
  }
})

test("never invents a global or request-based session", () => {
  for (const headers of [new Headers(), new Headers({ "x-request-id": "request-1" }), new Headers({ "x-session-id": " " }), new Headers({ "x-session-id": "a".repeat(513) })]) {
    expect(sessionPromptCacheScope(headers, "ws", "key")).toBeUndefined()
  }
  expect(sessionPromptCacheScope(new Headers({ "Session-Id": "session" }), "ws", "key"))
    .toBe(sessionPromptCacheScope(new Headers({ "X-Session-Id": " session " }), "ws", "key"))
})

test("Codex prefers stable session markers over changing input and skips requests without an anchor", () => {
  const scope = (payload: Record<string, unknown>, headers = {}) => codexCacheSession(payload, new Headers(headers), "ws", "key")
  const session = scope({ input: "one", session_id: "abc" })
  expect(session).toMatch(/^[a-f0-9]{64}$/)
  expect(scope({ input: "two" }, { "x-claude-code-session-id": "abc" })).toBe(session)
  expect(scope({ metadata: { user_id: "user_example_session_abc" } })).toBe(session)
  expect(scope({ input: "one" }, { "x-session-id": "xyz" })).toBe(scope({ input: "two" }, { "session-id": "xyz" }))
  expect(scope({ input: [{ type: "function_call_output", output: "ok" }] })).toBeUndefined()
  expect(scope({ input: "one" })).not.toBe(scope({ input: "two" }))
})
