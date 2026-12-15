import { describe, expect, test } from "bun:test"
import { createRealtimeSessions, type RealtimeCallInfo } from "./realtime-sessions"

describe("realtime sessions", () => {
  test("reserves each upstream account across workspaces, isolates owners and recovers on stop", () => {
    const sessions = createRealtimeSessions<{ close: () => void; signal: AbortSignal }>()
    const info: RealtimeCallInfo = { id: "call", accountName: "account", apiKeyName: "key", apiKeyId: "key", startedAt: 1, status: "connecting" }
    const controller = new AbortController()
    const session = { signal: controller.signal, close: () => { controller.abort(); sessions.delete("call") } }
    expect(sessions.reserve("call", "owner", "workspace", "account", info, session)).toBe(true)
    expect(sessions.reserve("other", "other", "another", "account", { ...info, id: "other" }, session)).toBe(false)
    expect(sessions.claim("call", "owner")).toBeUndefined()
    expect(sessions.list("another")).toEqual([])
    expect(sessions.stop("another", "call")).toBe(false)
    sessions.setStatus("call", "active")
    expect(sessions.claim("call", "other")).toBeUndefined()
    expect(sessions.claim("call", "owner")).toBe(session)
    expect(sessions.claim("call", "owner")).toBeUndefined()
    expect(sessions.stop("workspace", "call")).toBe(true)
    expect(controller.signal.aborted).toBe(true)
    expect(sessions.list("workspace")).toEqual([])
    expect(sessions.reserve("other", "other", "another", "account", { ...info, id: "other" }, session)).toBe(true)
  })
})

test("round robin skips busy and duplicate accounts with workspace-local ordering", () => {
  const sessions = createRealtimeSessions<{ close: () => void; signal: AbortSignal }>()
  const accounts = [{ accountId: "a" }, { accountId: "a" }, { accountId: "b" }, { accountId: "c" }]
  const info: RealtimeCallInfo = { id: "busy", accountName: "", apiKeyName: "", apiKeyId: "", startedAt: 0, status: "connecting" }
  const session = { close: () => {}, signal: new AbortController().signal }
  expect(sessions.selectAccount("one", accounts)?.accountId).toBe("a")
  expect(sessions.selectAccount("one", accounts)?.accountId).toBe("b")
  expect(sessions.selectAccount("two", accounts)?.accountId).toBe("a")
  sessions.reserve("busy", "other", "other", "c", info, session)
  expect(sessions.selectAccount("one", accounts)?.accountId).toBe("a")
  sessions.reserve("busy2", "other", "other", "a", info, session)
  sessions.reserve("busy3", "other", "other", "b", info, session)
  expect(sessions.selectAccount("one", accounts)).toBeUndefined()
  sessions.delete("busy")
  expect(sessions.selectAccount("one", accounts)?.accountId).toBe("c")
})
