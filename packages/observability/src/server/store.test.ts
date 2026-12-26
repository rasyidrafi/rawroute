import { expect, test } from "bun:test"
import { createLogStore, MAX_WORKSPACE_LOG_SCOPES, resolveLogStore } from "./store"

const input = { source: "gateway", event: "gateway.request.completed", message: "Gateway request completed", level: "info" as const, origin: "server" as const, requestId: null, details: { status: 200 } }
const global = { kind: "global" as const }

test("scopes retain and clear independently, with per-scope and total memory bounds", () => {
  const store = createLogStore(2, 4)
  const a = store.admitWorkspace("a"), b = store.admitWorkspace("b")
  store.record(input, global)
  store.record(input, a)
  store.record(input, b)
  store.record(input, a)
  store.record(input, a)
  expect(store.snapshot(a).entries).toHaveLength(2)
  expect(store.snapshot(a).evicted).toBe(1)
  expect(store.snapshot(b).entries).toHaveLength(1)
  expect(store.snapshot().entries).toHaveLength(1)
  store.clear(a)
  expect(store.snapshot(a).entries).toHaveLength(0)
  expect(store.snapshot(b).entries).toHaveLength(1)
  expect(store.snapshot().entries).toHaveLength(1)
  const snapshot = store.snapshot(b)
  snapshot.entries[0]!.details.status = 999
  expect(store.snapshot(b).entries[0]!.details.status).toBe(200)
})

test("global total bound evicts oldest entries across scopes", () => {
  const store = createLogStore(2, 3)
  for (const id of ["a", "b", "c", "d"]) store.record(input, store.admitWorkspace(id))
  expect(store.snapshot({ kind: "workspace", workspaceId: "a" }).evicted).toBe(1)
  expect(store.snapshot({ kind: "workspace", workspaceId: "d" }).entries).toHaveLength(1)
})

test("total eviction follows surviving entry order, not last buffer activity", () => {
  const store = createLogStore(2, 4)
  const a = store.admitWorkspace("a"), b = store.admitWorkspace("b")
  for (const [index, scope] of [a, global, b, a, a, b].entries()) {
    store.record({ ...input, requestId: String(index) }, scope)
  }
  expect(store.snapshot().evicted).toBe(1)
  expect(store.snapshot(a).evicted).toBe(1)
  expect(store.snapshot(a).entries.map(entry => entry.requestId)).toEqual(["4", "3"])
  store.record(input, global)
  expect(store.snapshot(b).entries.map(entry => entry.requestId)).toEqual(["5"])
  expect(store.snapshot(b).evicted).toBe(1)
  expect(store.snapshot().entries[0]).not.toHaveProperty("sequence")
})

test("admission and buffer pressure respect independent recency and protect global history", () => {
  const store = createLogStore()
  store.record(input, global)
  const first = store.admitWorkspace("global"), second = store.admitWorkspace("second")
  store.record(input, first)
  store.record(input, second)
  for (let i = 2; i < MAX_WORKSPACE_LOG_SCOPES; i++) store.record(input, store.admitWorkspace(String(i)))
  store.admitWorkspace("global") // refresh admission only
  store.record(input, second) // refresh buffer only
  store.record(input, store.admitWorkspace("extra"))
  expect(store.snapshot().entries).toHaveLength(1)
  expect(store.snapshot(first).entries).toHaveLength(0)
  expect(store.record(input, second)).toBe(false)
  expect(store.clear(second)).toBe(false)
  expect(store.snapshot(second).entries).toHaveLength(2)
  expect(store.record(input, first)).toBe(true)
})

test("deleting a workspace invalidates outstanding writers, including after re-admission", () => {
  const store = createLogStore()
  const old = store.admitWorkspace("a")
  store.record(input, old)
  store.deleteWorkspace("a")
  expect(store.record(input, old)).toBe(false)
  const next = store.admitWorkspace("a")
  expect(store.record(input, old)).toBe(false)
  expect(store.record(input, next)).toBe(true)
  expect(store.snapshot(next).entries).toHaveLength(1)
})

test("workspace buffer count is bounded and HMR replaces incompatible stores", () => {
  const store = createLogStore()
  for (let id = 0; id < 129; id++) store.record(input, store.admitWorkspace(String(id)))
  expect(store.snapshot({ kind: "workspace", workspaceId: "0" }).entries).toHaveLength(0)
  const runtime = { __rawrouteLogs: {} }
  const next = resolveLogStore(runtime)
  expect(resolveLogStore(runtime)).toBe(next)
})
