import { expect, spyOn, test } from "bun:test"
import * as auth from "../../../../auth"
import * as store from "../../../../store"
import * as catalog from "../../../../../contracts/catalog"
import { GET } from "./index"

test("model info reauthenticates and reuses only the current unexpired snapshot", async () => {
  const request = new Request("http://localhost/v1/model/info")
  const authenticate = spyOn(auth, "authenticateProxyKey").mockResolvedValue({
    workspace: { id: "w", name: "w", status: "active", isDefault: false, createdAt: "", updatedAt: "" },
    apiKey: { id: "k", name: "k", key: "secret", createdAt: "" },
  })
  const snapshot = { providers: [], models: [], aliases: [], combos: [] }
  const read = spyOn(store, "readCatalogData").mockResolvedValue(snapshot)
  const project = spyOn(catalog, "catalogLiteLlmModelInfo")
  const now = Date.now()
  const clock = spyOn(Date, "now").mockReturnValue(now)
  try {
    const first = await GET(request)
    first.headers.delete("cache-control")
    expect(await first.json()).toEqual({ data: [] })
    const hit = await GET(request)
    expect(hit.headers.get("cache-control")).toBe("private, no-store")
    expect(hit.headers.get("content-type")).toBe(Response.json(null).headers.get("content-type"))
    expect(await hit.json()).toEqual({ data: [] })
    expect(project).toHaveBeenCalledTimes(1)
    authenticate.mockResolvedValueOnce(undefined)
    expect((await GET(request)).status).toBe(401)
    expect(read).toHaveBeenCalledTimes(2)
    clock.mockReturnValue(now + 60_000)
    await GET(request)
    expect(project).toHaveBeenCalledTimes(2)
    read.mockResolvedValue({ ...snapshot })
    await GET(request)
    expect(project).toHaveBeenCalledTimes(3)
  } finally {
    clock.mockRestore()
    project.mockRestore()
    read.mockRestore()
    authenticate.mockRestore()
  }
})
