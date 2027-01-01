import { expect, test } from "bun:test"
import { ComboAffinityStore, comboSessionKey, type ComboTurn } from "./combo-affinity"

function bind(store: ComboAffinityStore, key: string, memberIndex: number, estimatedInput: number, now: number, usage?: { inputTokens?: number; cachedTokens?: number }, consumerKey?: string) {
  const turn = store.beginTurn(key, now, consumerKey)
  store.recordSuccess(key, turn, memberIndex, { estimatedInput, ...usage }, now)
  return turn
}

test("requires one consistent, valid session family and hashes session and branch identity", () => {
  const context = { workspaceId: "workspace", gatewayKeyId: "key", comboId: "combo", revision: "revision", protocol: "openai-responses" as const }
  expect(comboSessionKey(new Headers(), context)).toBeUndefined()
  expect(comboSessionKey(new Headers({ "session-id": "first", "x-session-id": "second" }), context)).toBeUndefined()
  expect(comboSessionKey(new Headers({ "session-id": "joined, duplicate" }), context)).toBeUndefined()
  const controlHeaders = { get: (name: string) => name === "session-id" ? "\u0001unsafe" : null } as Headers
  expect(comboSessionKey(controlHeaders, context)).toBeUndefined()
  const key = comboSessionKey(new Headers({ "session-id": "  same session  " }), context)
  expect(key).toMatch(/^[a-f0-9]{64}$/)
  expect(key).not.toContain("same session")
  expect(comboSessionKey(new Headers({ "session-id": "same session", "thread-id": "thread" }), context)).not.toBe(key)
  expect(comboSessionKey(new Headers({ "thread-id": "thread" }), context)).toBeDefined()
  expect(comboSessionKey(new Headers({ "thread-id": "" }), context)).toBeUndefined()
  expect(comboSessionKey(new Headers({ "thread-id": "   " }), context)).toBeUndefined()
  expect(comboSessionKey(new Headers({ "session-id": "same session", "x-slot-session-id": "" }), context)).not.toBe(key)
})

test("enters at 80k, or after repeated measured cache benefit", () => {
  const sizeStore = new ComboAffinityStore()
  bind(sizeStore, "size", 2, 79_999, 0)
  expect(sizeStore.preferredMember("size", 1)).toBeUndefined()
  bind(sizeStore, "size", 1, 80_000, 2)
  expect(sizeStore.preferredMember("size", 3)).toBe(1)

  const measuredStore = new ComboAffinityStore()
  bind(measuredStore, "measured", 4, 1_000, 0, { inputTokens: 20_000, cachedTokens: 16_000 })
  expect(measuredStore.preferredMember("measured", 1)).toBeUndefined()
  bind(measuredStore, "measured", 4, 1_000, 2, { inputTokens: 20_000, cachedTokens: 16_000 })
  expect(measuredStore.preferredMember("measured", 3)).toBe(4)
})

test("uses 0.75/0.25 EWMA before measured entry", () => {
  const store = new ComboAffinityStore()
  bind(store, "ewma", 1, 1_000, 0, { inputTokens: 100_000, cachedTokens: 10_000 })
  bind(store, "ewma", 1, 1_000, 1, { inputTokens: 20_000, cachedTokens: 20_000 })
  expect(store.preferredMember("ewma", 2)).toBeUndefined() // 0.325
  bind(store, "ewma", 1, 1_000, 3, { inputTokens: 20_000, cachedTokens: 20_000 })
  expect(store.preferredMember("ewma", 4)).toBeUndefined() // 0.49375
  bind(store, "ewma", 1, 1_000, 5, { inputTokens: 20_000, cachedTokens: 20_000 })
  expect(store.preferredMember("ewma", 6)).toBe(1) // 0.6203125
})

test("does not carry measured hits or small-turn streaks between combo members", () => {
  const store = new ComboAffinityStore()
  bind(store, "per-member", 0, 20_000, 0, { inputTokens: 20_000, cachedTokens: 18_000 })
  bind(store, "per-member", 0, 20_000, 1, { inputTokens: 20_000, cachedTokens: 18_000 })
  expect(store.preferredMember("per-member", 2)).toBe(0)

  bind(store, "per-member", 1, 20_000, 3, { inputTokens: 20_000, cachedTokens: 0 })
  expect(store.preferredMember("per-member", 4)).toBe(1)
  bind(store, "per-member", 1, 20_000, 5, { inputTokens: 20_000, cachedTokens: 0 })
  expect(store.preferredMember("per-member", 6)).toBeUndefined()
})

test("bounds tracked member state to the current combo member count", () => {
  const store = new ComboAffinityStore()
  const turn = store.beginTurn("bounded-members", 0, "consumer", 2)
  expect(store.recordSuccess("bounded-members", turn, 2, { estimatedInput: 80_000 }, 1)).toBe(false)
  expect(store.recordSuccess("bounded-members", turn, 1, { estimatedInput: 80_000 }, 2)).toBe(true)
  expect(store.preferredMember("bounded-members", 3)).toBe(1)
})

test("releases after two small turns without measured benefit", () => {
  const store = new ComboAffinityStore()
  bind(store, "release", 2, 80_000, 0)
  bind(store, "release", 1, 47_999, 1)
  expect(store.preferredMember("release", 2)).toBe(1)
  bind(store, "release", 1, 47_999, 3)
  expect(store.preferredMember("release", 4)).toBeUndefined()
})

test("suppresses size-only re-entry after three near-zero known hits for five minutes", () => {
  const store = new ComboAffinityStore()
  bind(store, "suppressed", 2, 80_000, 0)
  for (let index = 1; index <= 3; index++) {
    bind(store, "suppressed", 2, 90_000, index, { inputTokens: 100_000, cachedTokens: 4_999 })
  }
  expect(store.preferredMember("suppressed", 4)).toBeUndefined()
  bind(store, "suppressed", 1, 80_000, 5 * 60_000 + 4)
  expect(store.preferredMember("suppressed", 5 * 60_000 + 5)).toBe(1)
})

test("expires on idle and absolute TTL even when large successes refresh idle TTL", () => {
  const idleStore = new ComboAffinityStore()
  bind(idleStore, "idle", 3, 80_000, 0)
  expect(idleStore.preferredMember("idle", 15 * 60_000 - 1)).toBe(3)
  expect(idleStore.preferredMember("idle", 15 * 60_000)).toBeUndefined()

  const absoluteStore = new ComboAffinityStore()
  bind(absoluteStore, "absolute", 3, 80_000, 0)
  for (const minute of [15, 30, 45, 60, 75, 90, 105]) bind(absoluteStore, "absolute", 3, 80_000, minute * 60_000)
  expect(absoluteStore.preferredMember("absolute", 120 * 60_000)).toBeUndefined()
})

test("newer successful starts win, while reset invalidates in-flight commits", () => {
  const store = new ComboAffinityStore()
  const older = store.beginTurn("cas", 0)
  const newer = store.beginTurn("cas", 1)
  expect(store.recordSuccess("cas", newer, 4, { estimatedInput: 80_000 }, 2)).toBe(true)
  expect(store.recordSuccess("cas", older, 2, { estimatedInput: 80_000 }, 3)).toBe(false)
  expect(store.preferredMember("cas", 4)).toBe(4)
  const stale = store.beginTurn("cas", 5)
  store.resetSession("cas", 6)
  expect(store.recordSuccess("cas", stale, 7, { estimatedInput: 80_000 }, 7)).toBe(false)
  expect(store.preferredMember("cas", 8)).toBeUndefined()
})

test("enforces per-consumer and global caps by evicting the oldest idle entries", () => {
  const perConsumer = new ComboAffinityStore(10, 2)
  bind(perConsumer, "owner/a", 1, 80_000, 0, undefined, "owner")
  bind(perConsumer, "owner/b", 2, 80_000, 1, undefined, "owner")
  bind(perConsumer, "owner/c", 3, 80_000, 2, undefined, "owner")
  expect(perConsumer.preferredMember("owner/a", 3)).toBeUndefined()
  expect(perConsumer.preferredMember("owner/b", 3)).toBe(2)
  expect(perConsumer.preferredMember("owner/c", 3)).toBe(3)

  const total = new ComboAffinityStore(2, 2)
  const consumers = ["c1", "c2", "c3"]
  consumers.forEach((consumer, index) => {
    const key = `total/${consumer}`
    const turn = total.beginTurn(key, index, consumer)
    total.recordSuccess(key, turn, index, { estimatedInput: 80_000 }, index)
  })
  expect(total.preferredMember("total/c1", 3)).toBeUndefined()
  expect(total.preferredMember("total/c2", 3)).toBe(1)
  expect(total.preferredMember("total/c3", 3)).toBe(2)
})

test("rejects stale generations and does not treat unknown usage as a zero hit", () => {
  const store = new ComboAffinityStore()
  const turn: ComboTurn = store.beginTurn("unknown", 0)
  store.recordSuccess("unknown", turn, 1, { estimatedInput: 10_000 }, 1)
  expect(store.preferredMember("unknown", 2)).toBeUndefined()
  store.resetSession("unknown", 3)
  expect(store.recordSuccess("unknown", turn, 1, { estimatedInput: 80_000, inputTokens: 0, cachedTokens: 0 }, 4)).toBe(false)
})
