import { afterEach, expect, test } from "bun:test"
import { closeLocalDatabase, FieldPath, getSqliteDatabase, listLocalDocuments, withTransaction } from "./database"

process.env.SQLITE_PATH = ":memory:"
afterEach(closeLocalDatabase)

test("catalog snapshots retain ordered, isolated data after a transaction and database close", async () => {
  const db = getSqliteDatabase()
  const models = db.collection("providers").doc("one").collection("models")
  const batch = db.batch()
  for (const id of ["c", "b", "a", "excluded"]) {
    batch.set(models.doc(id), { rank: 1, provider: "one", routes: [{ id, tags: ["α"] }] })
  }
  await batch.commit()
  const query = models.where("provider", "in", ["one", "two"]).where(FieldPath.documentId(), "!=", "excluded")
    .orderBy("rank", "desc").limit(2)
  const snapshots = await db.runTransaction(async tx => {
    const result = await tx.get(query)
    const first = await tx.get(models.doc("a"))
    tx.delete(models.doc("a"))
    return { result, first }
  })
  const missing = await models.doc("a").get()
  expect(missing.exists).toBe(false)
  expect(missing.data()).toBeUndefined()
  await closeLocalDatabase()
  expect(snapshots.result.docs.map(doc => doc.ref.path)).toEqual(["providers/one/models/a", "providers/one/models/b"])
  for (const snapshot of [snapshots.first, snapshots.result.docs[0]!]) {
    expect(snapshot.exists).toBe(true)
    snapshot.data().routes[0].tags.push("changed")
    expect(snapshot.data().routes).toEqual([{ id: "a", tags: ["α"] }])
  }
})

test("non-snapshot SQL and document listings still return decoded data", async () => {
  const doc = getSqliteDatabase().collection("models").doc("a")
  const value = { snapshot_json: "user field", data: { enabled: false } }
  await doc.set(value)
  const result = await withTransaction(client => client.query("SELECT data FROM rawroute_documents WHERE path = $1", [doc.path]))
  expect(result.rows[0]?.data).toEqual(value)
  expect((await listLocalDocuments("models"))[0]?.data).toEqual(value)
  expect((await doc.get()).data()).toEqual(value)
})
