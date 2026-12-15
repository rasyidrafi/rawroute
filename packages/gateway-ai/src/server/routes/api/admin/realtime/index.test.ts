import { expect, mock, test } from "bun:test"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"

const calls = [{ id: "call-a", workspace: "a", apiKeyId: "key-id", apiKeyName: "App", accountName: "Account", startedAt: 123, status: "active" }]
const stop = mock((workspace: string, id: string) => {
  const index = calls.findIndex(call => call.workspace === workspace && call.id === id)
  if (index < 0) return false
  calls.splice(index, 1)
  return true
})
mock.module("../../../../gateway/realtime", () => ({
  listRealtimeCalls: (workspace: string) => calls.filter(call => call.workspace === workspace).map(call => ({ id: call.id, apiKeyId: call.apiKeyId, apiKeyName: call.apiKeyName, accountName: call.accountName, startedAt: call.startedAt, status: call.status })),
  stopRealtimeCall: stop,
}))
const { GET } = await import("./index")
const { DELETE } = await import("./by-call/index")
const request = new Request("http://localhost/api/admin/realtime/call-a", { method: "DELETE" })
const scoped = <T>(id: string, fn: () => T) => runInWorkspace({ id, storageMode: "scoped" }, fn)

test("list and stop use the current workspace and hide foreign calls", async () => {
  expect(await scoped("b", GET).json()).toEqual({ calls: [], now: expect.any(Number) })
  const listed = scoped("a", GET)
  expect(listed.headers.get("cache-control")).toBe("no-store")
  expect(await listed.json()).toEqual({ calls: [{ id: "call-a", apiKeyId: "key-id", apiKeyName: "App", accountName: "Account", startedAt: 123, status: "active" }], now: expect.any(Number) })
  expect(scoped("b", () => DELETE(request, { callId: "call-a" })).status).toBe(404)
  expect(scoped("a", () => DELETE(request, { callId: "call-a" })).status).toBe(200)
  expect(scoped("a", () => DELETE(request, { callId: "call-a" })).status).toBe(404)
})

test("handlers require workspace scope", () => {
  expect(() => GET()).toThrow("Workspace scope is required")
  expect(() => DELETE(request, { callId: "call-a" })).toThrow("Workspace scope is required")
})
