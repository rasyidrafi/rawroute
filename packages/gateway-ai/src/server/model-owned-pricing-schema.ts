import type { Database } from "bun:sqlite"

export function assertModelOwnedPricingSchema(database: Database, initial = false) {
  const table = database.query("SELECT name FROM sqlite_master WHERE type='table' AND name='ai_model_owned_pricing_schema'").get()
  if (!table && initial && !database.query("SELECT 1 FROM rawroute_documents LIMIT 1").get()) {
    database.run("CREATE TABLE ai_model_owned_pricing_schema(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL)")
    database.run("INSERT INTO ai_model_owned_pricing_schema VALUES(1,1)")
    return
  }
  if (table && database.query<{ version: number }, []>("SELECT version FROM ai_model_owned_pricing_schema WHERE id=1").get()?.version !== 1) throw new Error("Unsupported model-owned pricing schema version")
  if (!table) throw new Error("Model-owned pricing requires offline migration: scripts/migrations/model-owned-pricing.ts")
}
