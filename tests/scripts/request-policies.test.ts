import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { migrateRequestPolicies } from "../../scripts/migrations/request-policies"

test("offline policy conversion preserves independent tiers and custom effort, backs up and is idempotent", () => {
  const dir=mkdtempSync(join(tmpdir(),"request-policy-")), file=join(dir,"db"), backup=join(dir,"backup")
  try {
    const db=new Database(file)
    db.run("CREATE TABLE rawroute_documents(path TEXT PRIMARY KEY, collection_path TEXT, document_id TEXT, data TEXT, updated_at TEXT)")
    const put=(collection:string,value:unknown)=>db.run("INSERT INTO rawroute_documents VALUES(?,?,?,?,NULL)", [`rawroute_workspaces/a/${collection}/x`,`rawroute_workspaces/a/${collection}`,"x",JSON.stringify(value)])
    const override={modelId:"p/b",reasoning:{mode:"override",effort:"custom"}}
    const original={members:[{modelId:"p/a",reasoning:{mode:"inherit"},serviceTier:"fast"},override]}
    put("combos",original);put("providers/p/models",{requestDefaults:{reasoning:{mode:"provider-default"}}});db.close()
    expect(migrateRequestPolicies(file).changedDocuments).toBe(2)
    expect(()=>migrateRequestPolicies(file,{apply:true})).toThrow("Stop all writers")
    expect(migrateRequestPolicies(file,{apply:true,writersStopped:true,backup}).applied).toBe(true)
    const read=(path:string)=>{const copy=new Database(path,{readonly:true});try{return JSON.parse(copy.query<{data:string},[]>("SELECT data FROM rawroute_documents WHERE collection_path LIKE '%/combos'").get()!.data)}finally{copy.close()}}
    expect(read(backup)).toEqual(original)
    expect(read(file).members).toEqual([{modelId:"p/a",reasoning:{mode:"provider-default"},serviceTier:"fast"},override])
    expect(migrateRequestPolicies(file).required).toBe(false)
  } finally {rmSync(dir,{recursive:true,force:true})}
})
