import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import { storagePersistenceFixture } from "../fixtures/storage-persistence"
import { ensureLocalDatabase, closeLocalDatabase, getSqliteDatabase } from "../../packages/platform/src/server/database"
import { createWorkspaceRepository } from "../../packages/platform/src/server/workspace-repository"
import { runInWorkspace } from "../../packages/platform/src/server/workspace-context"
import { storageActions } from "../../packages/gateway-storage/src/contracts"
import { saveStorageConnection, repairStorageConnection, attachStorageBucket, createStorageKey, setStorageCapabilities, beginMultipart, recoveryConnection, recoveryMultiparts } from "../../packages/gateway-storage/src/server/repository"
import { cleanupStorageWorkspace, resolveStorageMultipart } from "../../packages/gateway-storage/src/server/service"
import { storageDocumentIntegration } from "../../packages/gateway-storage/src/server/repository"
import { installDocumentIntegrations } from "../../packages/platform/src/server/database"
import { apiRoutes } from "../../apps/console/src/server/routes"
import { createSession, readMeta, updateMeta, createWorkspace, deleteWorkspace, getWorkspace } from "../../packages/platform/src/server/runtime"

const fixture = storagePersistenceFixture()
let upstream: ReturnType<typeof Bun.serve>
let origin: string
let acceptOld = true
let failAbort = true
let aborts = 0
let objectsDeleted = 0
const remoteId = "provider-upload-123"
const object = "attached-object"
let remoteExists = true

beforeAll(async () => {
  fixture.configure()
  upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url)
    const authorization = request.headers.get("authorization") || ""
    const accepted = authorization.includes("Credential=replacement/") || (acceptOld && authorization.includes("Credential=revoked/"))
    if (!accepted) return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403, headers: { "content-type": "application/xml" } })
    if (url.pathname === "/recovery-bucket/attached-object" && request.method === "GET") return new Response(object)
    if (url.pathname === "/recovery-bucket/attached-object" && request.method === "DELETE") { objectsDeleted++; return new Response(null, { status: 204 }) }
    if (url.pathname !== "/recovery-bucket/uncertain" || url.searchParams.get("uploadId") !== remoteId || !remoteExists) return new Response("<Error><Code>NoSuchUpload</Code></Error>", { status: 404 })
    if (request.method === "GET") return new Response("<ListPartsResult><IsTruncated>false</IsTruncated></ListPartsResult>", { headers: { "content-type": "application/xml" } })
    if (request.method === "DELETE") {
      aborts++
      if (failAbort) return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 })
      remoteExists = false
      return new Response(null, { status: 204 })
    }
    return new Response(null, { status: 404 })
  } })
  origin = upstream.url.origin
  process.env.STORAGE_S3_ALLOWED_ORIGINS = origin
  installDocumentIntegrations([storageDocumentIntegration])
  await ensureLocalDatabase()
})
afterAll(async () => { await closeLocalDatabase(); await upstream.stop(true); fixture.cleanup() })
beforeEach(() => { fixture.configure(); process.env.STORAGE_S3_ALLOWED_ORIGINS = origin })

test("durable deletion recovery verifies ownership, retains failed aborts, rotates revoked credentials, and never replays completed participants", async () => {
  let priorRuns = 0
  const participants = [{ id: "prior", cleanup: async () => { priorRuns++ } }, { id: "storage", cleanup: cleanupStorageWorkspace }]
  let repo = createWorkspaceRepository({ participants })
  const workspace = await repo.createWorkspace("Recovery restart")
  const scope = <T,>(callback: () => T) => runInWorkspace(workspace, callback)
  const credentials = { accessKeyId: "revoked", secretAccessKey: "test-revoked-secret" }
  const connection = await scope(() => saveStorageConnection({ name: "Recovery", endpoint: origin, region: "us-east-1", ...credentials }))
  const bucket = await scope(() => attachStorageBucket({ connectionId: connection.id, name: "recovery-logical", upstreamBucket: "recovery-bucket" }))
  await scope(() => setStorageCapabilities(connection.id, connection.revision, Object.fromEntries(storageActions.map(action => [action, "supported"]))))
  const key = await scope(() => createStorageKey({ name: "Client", bucketIds: [bucket.id], actions: [...storageActions] }))
  const snapshot = await recoveryConnection(connection.id, workspace.id)
  const upload = await scope(() => beginMultipart(bucket, key.key.id, "uncertain", snapshot))
  await expect(repo.deleteWorkspace(workspace.id, workspace.name)).rejects.toThrow("ambiguous")
  expect(priorRuns).toBe(1)
  const progress = () => getSqliteDatabase().collection("rawroute_workspace_deletions").doc(workspace.id).get().then(result => result.data())
  expect(await progress()).toMatchObject({ state: "failed", failedParticipant: "storage", completed: ["prior"] })
  await closeLocalDatabase()
  await ensureLocalDatabase()
  repo = createWorkspaceRepository({ participants })
  await repo.recoverWorkspaceDeletions()
  expect(priorRuns).toBe(1)
  const recovery = <T,>(callback: () => Promise<T>) => repo.runDeletionRecovery(workspace.id, "storage", callback)
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  const held = recovery(async () => { entered(); await gate })
  await started
  await expect(repo.deleteWorkspace(workspace.id, workspace.name)).rejects.toThrow("recovery is in progress")
  await expect(recovery(async () => undefined)).rejects.toThrow("in progress")
  release()
  await held
  await expect(recovery(() => resolveStorageMultipart(upload.id, { remoteId: "wrong" }))).rejects.toThrow("could not be verified")
  expect((await recoveryMultiparts(workspace.id))[0]?.remoteId).toBeUndefined()
  await expect(recovery(() => resolveStorageMultipart(upload.id, { remoteId }))).rejects.toThrow()
  expect((await recoveryMultiparts(workspace.id))[0]).toMatchObject({ remoteId, state: "aborting" })
  expect(aborts).toBe(1)
  acceptOld = false
  failAbort = false
  await expect(repo.deleteWorkspace(workspace.id, workspace.name)).rejects.toThrow()
  expect((await recoveryMultiparts(workspace.id))[0]?.remoteId).toBe(remoteId)
  const updated = await recovery(() => repairStorageConnection({ id: connection.id, accessKeyId: "replacement", secretAccessKey: "test-replacement-secret" }))
  expect(updated.id).toBe(connection.id)
  expect(updated.revision).toBe(connection.revision + 1)
  expect(updated.capabilities).toEqual({})
  await recovery(() => resolveStorageMultipart(upload.id, {}))
  expect(remoteExists).toBe(false)
  expect(await recoveryMultiparts(workspace.id)).toHaveLength(0)
  expect(await progress()).toMatchObject({ state: "failed", completed: ["prior"] })
  await repo.deleteWorkspace(workspace.id, workspace.name)
  expect(priorRuns).toBe(1)
  expect(await repo.getWorkspace(workspace.id)).toBeUndefined()
  expect(await progress()).toMatchObject({ state: "complete", completed: ["prior", "storage"] })
  await repo.recoverWorkspaceDeletions()
  expect(priorRuns).toBe(1)
  expect(aborts).toBe(2)
  expect(objectsDeleted).toBe(0)
  expect(await (await fetch(`${origin}/recovery-bucket/attached-object`, { headers: { authorization: "Credential=replacement/" } })).text()).toBe(object)
})

test("actual recovery routes require a session, a failed Storage checkpoint and an explicit owner", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: apiRoutes })
  try {
    await readMeta()
    await updateMeta(meta => { meta.admin.mustChangePassword = false })
    const cookie = (await createSession(new Request(server.url))).split(";", 1)[0]!
    const workspace = await createWorkspace("Route recovery")
    const scope = <T,>(callback: () => T) => runInWorkspace(workspace, callback)
    const connection = await scope(() => saveStorageConnection({ name: "Route", endpoint: origin, region: "us-east-1", accessKeyId: "replacement", secretAccessKey: "test-replacement-secret" }))
    const bucket = await scope(() => attachStorageBucket({ connectionId: connection.id, name: "route-logical", upstreamBucket: "route-bucket" }))
    await scope(() => setStorageCapabilities(connection.id, connection.revision, Object.fromEntries(storageActions.map(action => [action, "supported"]))))
    const key = await scope(() => createStorageKey({ name: "Route key", bucketIds: [bucket.id], actions: [...storageActions] }))
    const snapshot = await recoveryConnection(connection.id, workspace.id)
    const upload = await scope(() => beginMultipart(bucket, key.key.id, "uncertain", snapshot))
    const path = new URL(`/api/admin/storage/recovery/${workspace.id}`, server.url)
    expect((await fetch(path)).status).toBe(401)
    expect((await fetch(path, { headers: { cookie } })).status).toBe(409)
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    const activity = scope(async () => { entered(); await gate })
    await started
    const deletion = deleteWorkspace(workspace.id, workspace.name)
    while ((await getWorkspace(workspace.id))?.status !== "deleting") await Bun.sleep(1)
    expect((await fetch(path, { headers: { cookie } })).status).toBe(423)
    release()
    await activity
    await expect(deletion).rejects.toThrow("ambiguous")
    expect((await fetch(new URL("/api/admin/storage", server.url), { headers: { cookie, "x-rawroute-workspace-id": workspace.id } })).status).toBe(409)
    expect((await fetch(path, { headers: { cookie } })).status).toBe(200)
    const post = (body: object) => fetch(path, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) })
    expect((await post({ action: "delete-connection", id: connection.id })).status).toBe(400)
    expect((await post({ action: "cleanup-multipart", id: "wrong", confirmedAbsent: true })).status).toBe(400)
    expect((await recoveryMultiparts(workspace.id))).toHaveLength(1)
    expect((await post({ action: "cleanup-multipart", id: upload.id, confirmedAbsent: true })).status).toBe(200)
    await deleteWorkspace(workspace.id, workspace.name)
    expect((await fetch(path, { headers: { cookie } })).status).toBe(409)
  } finally { await server.stop(true) }
})
