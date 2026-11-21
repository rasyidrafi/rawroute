import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { assertModelOwnedPricingSchema } from "../../packages/gateway-ai/src/server/model-owned-pricing-schema"

test("bootstrap only empty databases and preserve unsupported markers", () => {
  const db = new Database(":memory:")
  db.run("CREATE TABLE rawroute_documents(data TEXT)")
  assertModelOwnedPricingSchema(db, true)
  expect(db.query("SELECT version FROM ai_model_owned_pricing_schema").get()).toEqual({ version: 1 })
  db.run("UPDATE ai_model_owned_pricing_schema SET version=2")
  expect(() => assertModelOwnedPricingSchema(db, true)).toThrow("Unsupported")
  expect(db.query("SELECT version FROM ai_model_owned_pricing_schema").get()).toEqual({ version: 2 })
  db.run("DROP TABLE ai_model_owned_pricing_schema")
  db.run("INSERT INTO rawroute_documents VALUES('{}')")
  expect(() => assertModelOwnedPricingSchema(db, true)).toThrow("offline migration")
  expect(db.query("SELECT name FROM sqlite_master WHERE name='ai_model_owned_pricing_schema'").get()).toBeNull()
  db.close()
})
