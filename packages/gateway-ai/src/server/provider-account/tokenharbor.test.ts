import { afterEach, expect, test } from "bun:test"
import { fetchTokenHarborAccount, setTokenHarborFetchForTests } from "./tokenharbor"

const allowance = { on_plan: true, plan_name: "Office Pass", plan_used_pct: 100, plan_exhausted: false, used_pct: 24, exhausted: true, models_enabled: true, activated: true, reset_at: "2026-11-12T09:12:44.512+00:00" }
afterEach(() => setTokenHarborFetchForTests(undefined))

test("uses fixed endpoint and bearer with safe transport; flags decide status", async () => {
  let options: RequestInit | undefined
  setTokenHarborFetchForTests((async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(url).toBe("https://tokenharbor.ai/api/cli/free-tier")
    options = init
    return Response.json(allowance)
  }) as unknown as typeof fetch)
  const result = await fetchTokenHarborAccount("secret-key")
  expect(options?.headers).toEqual({ authorization: "Bearer secret-key", accept: "application/json" })
  expect(options?.redirect).toBe("error")
  expect(options?.signal).toBeInstanceOf(AbortSignal)
  expect(result.account.windows).toEqual([
    { label: "Pass", percent: 100, resets: allowance.reset_at, status: undefined },
    { label: "Free models", percent: 24, resets: allowance.reset_at, status: "exhausted" },
  ])
  expect(result.partial).toBe(false)
  expect(result.sectionErrors).toEqual([])
})

test("omits inactive pass and distinguishes disabled and unstarted", async () => {
  setTokenHarborFetchForTests((async () => Response.json({ ...allowance, on_plan: false, plan_name: null, models_enabled: false, exhausted: true, activated: false, reset_at: null })) as unknown as typeof fetch)
  const { account } = await fetchTokenHarborAccount("secret-key")
  expect(account.plan).toBeUndefined()
  expect(account.windows).toEqual([{ label: "Free models", percent: 24, resets: undefined, status: "disabled" }])
})

test("filters echoed key and rejects malformed core fields", async () => {
  setTokenHarborFetchForTests((async () => Response.json({ ...allowance, plan_name: "secret-key" })) as unknown as typeof fetch)
  expect(JSON.stringify(await fetchTokenHarborAccount("secret-key"))).not.toContain("secret-key")
  for (const update of [{ used_pct: 101 }, { plan_used_pct: 0.2 }, { on_plan: "true" }, { reset_at: "bad" }, { reset_at: "0" }, { reset_at: "2026-02-30T10:00:00Z" }, { reset_at: "2026-11-12" }, { models_enabled: null }, { activated: null }, { exhausted: null }, { plan_exhausted: null }, { plan_name: {} }]) {
    setTokenHarborFetchForTests((async () => Response.json({ ...allowance, ...update })) as unknown as typeof fetch)
    await expect(fetchTokenHarborAccount("secret-key")).rejects.toThrow("malformed")
  }
})

test("sanitizes error bodies and transport errors", async () => {
  for (const status of [401, 403, 500]) {
    setTokenHarborFetchForTests((async () => Response.json({ error: "secret-key", message: "secret-key" }, { status })) as unknown as typeof fetch)
    const error = await fetchTokenHarborAccount("secret-key").catch((e: Error) => e.message)
    expect(error).not.toContain("secret-key")
    expect(error).toContain(status === 401 ? "rejected" : status === 403 ? "Verify" : "Try again")
  }
  setTokenHarborFetchForTests((async () => { throw new Error("secret-key") }) as unknown as typeof fetch)
  expect(await fetchTokenHarborAccount("secret-key").catch((e: Error) => e.message)).not.toContain("secret-key")
})
