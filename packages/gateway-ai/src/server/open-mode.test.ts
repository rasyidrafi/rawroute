import { expect, test } from "bun:test"
import { getSqliteDatabase } from "@rawroute/platform/server/database"
import { collectionPrefix } from "@rawroute/platform/server/storage-config"
import { configurePlatformServer, createWorkspace, resetWorkspacesForTests } from "@rawroute/platform/server/runtime"
import { runInWorkspace } from "@rawroute/platform/server/workspace-context"
import { authenticateProxyKey } from "./auth"
import { initializeAiPersistence } from "./local-db"
import { _resetMemoryBackend, cleanupAiWorkspace, createApiKey, deleteApiKey, endpointKeys, rotateApiKey, setOpenMode, updateApiKeyName } from "./store"

for (const backend of ["memory", "sqlite"]) test(`${backend}: open mode has one owner, registers once and never re-badges previous sessions`, async () => {
  process.env.NODE_ENV = "test"
  process.env.STORAGE_BACKEND = backend
  initializeAiPersistence()
  configurePlatformServer({ identity: { initialize: () => {}, changed: () => {} }, participants: [] })
  try {
    _resetMemoryBackend()
    await resetWorkspacesForTests()
    const a = await createWorkspace("Open")
    const b = await createWorkspace("Closed")
    const auth = (key?: string) => authenticateProxyKey(new Request("https://gateway.test/v1/models", { headers: key ? { "x-api-key": key } : {} }))
    await runInWorkspace(b, () => createApiKey("Existing", "existing"))
    expect(await auth("unknown")).toBeUndefined()
    expect(await Promise.all([a, b].map(workspace => runInWorkspace(workspace, () => setOpenMode(true))))).toEqual([true, false])
    expect(await runInWorkspace(b, () => setOpenMode(false))).toBe(false)
    expect((await runInWorkspace(b, endpointKeys)).openMode).toBe("unavailable")
    expect((await auth("existing"))?.workspace.id).toBe(b.id)
    for (const value of [undefined, "   ", "x".repeat(257), "ek-rr-temporary"]) expect(await auth(value)).toBeUndefined()
    const token = "sk-rr-cunknown-middle3729"
    const hits = await Promise.all(Array.from({ length: 8 }, () => auth(token)))
    const id = hits[0]!.apiKey.id
    expect(hits.every(hit => hit?.workspace.id === a.id && hit.apiKey.id === id)).toBe(true)
    await runInWorkspace(a, async () => {
      if (backend === "sqlite") {
        const ref = getSqliteDatabase().collection(`${collectionPrefix()}_workspaces`).doc(a.id).collection("apiKeys").doc(id)
        await ref.update({ keyPreview: "" }) // Simulate a legacy hash-only record.
      }
      await updateApiKeyName(id, "Renamed")
      if (backend === "sqlite") {
        expect((await endpointKeys()).apiKeys[0]?.keyPreview).toBeUndefined()
        expect((await auth(token))?.apiKey.id).toBe(id)
      }
      const registered = await endpointKeys()
      expect(registered.apiKeys).toHaveLength(1)
      expect(registered.apiKeys[0]).toMatchObject({ fromOpenMode: true, key: "", name: "Renamed" })
      expect(registered.apiKeys[0]?.keyPreview).toBe(`sk-rr-c${"•".repeat(20)}3729`)
      expect(JSON.stringify(registered)).not.toMatch(/unknown|keyHash|openSession/)
      await setOpenMode(false)
      expect((await endpointKeys()).apiKeys[0]?.fromOpenMode).toBeUndefined()
      expect((await auth(token))?.apiKey.id).toBe(id)
      expect(await auth("other")).toBeUndefined()
      await setOpenMode(true)
      expect((await endpointKeys()).apiKeys[0]?.fromOpenMode).toBeUndefined()
      const other = await auth("other")
      await deleteApiKey(other!.apiKey.id)
      await setOpenMode(false)
      expect(await auth("other")).toBeUndefined()
      await rotateApiKey(id, "replacement")
      expect((await endpointKeys()).apiKeys[0]?.keyPreview).toBeUndefined()
      expect(await auth(token)).toBeUndefined()
      expect((await auth("replacement"))?.apiKey.id).toBe(id)
      await setOpenMode(true)
    })
    await cleanupAiWorkspace(a.id)
    expect(await runInWorkspace(b, () => setOpenMode(true))).toBe(true)
  } finally {
    _resetMemoryBackend()
    await resetWorkspacesForTests()
  }
})
