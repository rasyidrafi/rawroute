import { afterEach, beforeEach, expect, test } from "bun:test"
import { DEFAULT_WORKSPACE_ID } from "@rawroute/platform/contracts/workspace"
import { closeLocalDatabase } from "@rawroute/platform/server/database"
import { configurePlatformServer, resetWorkspacesForTests } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { _resetMemoryBackend, createApiKey, deleteApiKey, rotateApiKey } from "../store"
import { authenticateRealtime, issueRealtimeSecret } from "./realtime-auth"

const workspace = { id: DEFAULT_WORKSPACE_ID, storageMode: "scoped" as const }
let keyId = ""
beforeEach(async () => {
  await closeLocalDatabase()
  Object.assign(process.env, { NODE_ENV: "test", STORAGE_BACKEND: "memory", SQLITE_PATH: ":memory:" })
  _resetMemoryBackend()
  configurePlatformServer({ identity: { initialize: () => {}, changed: () => {} }, participants: [] })
  await resetWorkspacesForTests()
  keyId = (await runInWorkspace(workspace, () => createApiKey("test", "permanent-token"))).id
})
afterEach(async () => { await closeLocalDatabase(); await resetWorkspacesForTests(); _resetMemoryBackend() })

function issue(body: unknown, token = "permanent-token") {
  return issueRealtimeSecret(new Request("http://localhost/v1/realtime/client_secrets", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }))
}
function request(token: string) { return new Request("http://localhost/v1/realtime", { headers: { authorization: `Bearer ${token}` } }) }
const session = { type: "realtime", model: "codex/skydive", instructions: "hello" }

test("issues a scoped credential, atomically consumes once, and retains its owner for sideband", async () => {
  const response = await issue({ session })
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  const result = await response.json() as { value: string; expires_at: number; session: typeof session }
  expect(result.session).toEqual(session)
  expect(result.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000))
  expect(JSON.stringify(result)).not.toContain("permanent-token")
  const first = await authenticateRealtime(request(result.value))
  const second = await authenticateRealtime(request(result.value))
  expect(first?.session).toEqual(session)
  expect(first?.owner).toBe(second?.owner)
  expect(first?.consume()).toBe(true)
  expect(second?.consume()).toBe(false)
  const ws = new Request("http://localhost/v1/realtime", { headers: { upgrade: "websocket", "sec-websocket-protocol": `realtime, openai-insecure-api-key.${result.value}` } })
  expect((await authenticateRealtime(ws))?.owner).toBe(first?.owner)
  const another = await (await issue({ session })).json() as { value: string }
  expect((await authenticateRealtime(request(another.value)))?.owner).not.toBe(first?.owner)
  expect((await authenticateRealtime(request("permanent-token")))?.owner).toBe(JSON.stringify([workspace.id, keyId]))
  expect(await authenticateRealtime(new Request(`http://localhost/v1/realtime?token=${result.value}`))).toBeUndefined()
  expect(await authenticateRealtime(new Request("http://localhost", { headers: { upgrade: "websocket", "sec-websocket-protocol": "openai-insecure-api-key.permanent-token" } }))).toBeUndefined()
  expect((await issue({ session }, result.value)).status).toBe(401)
})

test("rejects invalid sessions and expiration bounds", async () => {
  for (const body of [{}, { session: { type: "realtime", model: "../invalid" } }, { session: { type: "other", model: "skydive" } }, { session, expires_after: { anchor: "created_at", seconds: 601 } }, { session, expires_after: { anchor: "created_at", seconds: 0 } }, { session, expires_after: { anchor: "other", seconds: 60 } }]) {
    expect((await issue(body)).status).toBe(400)
  }
  // Standard Realtime model IDs pass through by shape; the upstream validates availability.
  expect((await issue({ session: { type: "realtime", model: "other", unsupported: true } })).status).toBe(200)
  expect((await issue({ session, expires_after: { anchor: "created_at", seconds: 600 } })).status).toBe(200)
  expect((await issue({ session }, "invalid")).status).toBe(401)
})

test("rotation and deletion revoke existing secrets", async () => {
  const first = await (await issue({ session })).json() as { value: string }
  await runInWorkspace(workspace, () => rotateApiKey(keyId, "replacement-token"))
  expect(await authenticateRealtime(request(first.value))).toBeUndefined()
  const second = await (await issue({ session }, "replacement-token")).json() as { value: string }
  await runInWorkspace(workspace, () => deleteApiKey(keyId))
  expect(await authenticateRealtime(request(second.value))).toBeUndefined()
})

test("expiration invalidates both authentication and previously obtained consume closures", async () => {
  const now = Date.now
  let time = now()
  Date.now = () => time
  try {
    const result = await (await issue({ session, expires_after: { anchor: "created_at", seconds: 1 } })).json() as { value: string }
    const principal = await authenticateRealtime(request(result.value))
    time += 2000
    expect(principal?.consume()).toBe(false)
    expect(await authenticateRealtime(request(result.value))).toBeUndefined()
  } finally { Date.now = now }
})

test("requires an unambiguous bearer and bounds issued session data by bytes", async () => {
  const malformed = new Request("http://local", { method: "POST", headers: { authorization: "Bearer\twrong", "x-api-key": "permanent-token" }, body: JSON.stringify({ session }) })
  expect(await authenticateRealtime(malformed)).toBeUndefined()
  expect((await issueRealtimeSecret(malformed)).status).toBe(401)
  expect((await issue({ session: { ...session, instructions: "😀".repeat(17_000) } })).status).toBe(413)
  expect((await issue({ session: { ...session, platform: "unsupported" } })).status).toBe(400)
  // Fixed Live/Skydive sessions reject unknown keys; standard model IDs pass through.
  expect((await issue({ session: { ...session, unsupported: true } })).status).toBe(400)
  expect((await issue({ session: { type: "realtime", model: "gpt-realtime", unsupported: true } })).status).toBe(200)
})

test("one issuer cannot exhaust the shared credential pool", async () => {
  const results = await Promise.all(Array.from({ length: 129 }, () => issue({ session })))
  expect(results.filter(r => r.status === 429)).toHaveLength(1)
  await runInWorkspace(workspace, () => createApiKey("another", "other-token"))
  expect((await issue({ session }, "other-token")).status).toBe(200)
})

test("rejects excessive nesting in a bounded secret request", async () => {
  const body = '{"session":{"type":"realtime","model":"gpt-realtime","audio":' + "[".repeat(6000) + "]".repeat(6000) + "}}"
  const response = await issueRealtimeSecret(new Request("http://local", { method: "POST", headers: { authorization: "Bearer permanent-token" }, body }))
  expect(response.status).toBe(400)
})

test("bounds nested transcription settings before cloning the secret", async () => {
  const session = { type: "transcription", audio: { input: { transcription: { model: "gpt-live-transcribe", keywords: ["😀".repeat(9000)] } } } }
  expect((await issue({ session })).status).toBe(400)
})
