import { expect, spyOn, test } from "bun:test"
import * as store from "../../../../store"
import * as accounts from "../../../../provider-account"
import * as limits from "../../../../provider-account/usage-limits"
import { GET } from "./index"

test("providers reads each ordinary request and preserves query dispatch precedence", async () => {
  const list = spyOn(store, "listProviders").mockResolvedValue([])
  const adapters = spyOn(accounts, "accountAdapters").mockResolvedValue([])
  const usage = spyOn(limits, "usageLimits").mockResolvedValue(Response.json({ usage: true }))
  const request = (query = "") => new Request(`http://localhost/api/admin/providers${query}`)
  try {
    expect(await (await GET(request())).json()).toEqual({ providers: [] })
    expect(await (await GET(request("?other"))).json()).toEqual({ providers: [] })
    const response = await GET(request("?usageLimits&%61ccountAdapters"))
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(adapters).toHaveBeenCalledTimes(1)
    expect(await (await GET(request("?usageLimits"))).json()).toEqual({ usage: true })
    expect(usage).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledTimes(2)
  } finally {
    usage.mockRestore()
    adapters.mockRestore()
    list.mockRestore()
  }
})
