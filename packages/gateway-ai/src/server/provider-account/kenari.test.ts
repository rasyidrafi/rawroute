import { afterEach, expect, test } from "bun:test"
import { fetchKenariAccount, setKenariFetchForTests } from "./kenari"

const balance = { object: "account.balance", balance_micro_idr: 25_000_000_000, reserved_micro_idr: 1_500_000, available_micro_idr: 24_998_500_000, currency: "IDR" }
const quota = {
  plan: { name: "Indie", windows: { week: { budget_rp: 75000, used_rp: 12000, remaining_rp: 63000, used_frac: 0.16, resets_at: "2026-10-13T07:12:00Z" } } },
  coupon: null,
  alert_pct: 80,
}
const usage = {
  object: "usage.summary",
  start: 0,
  end: 0,
  data: [
    { model: "deepseek-v4-flash", billing_kind: "payg", requests: 120, prompt_tokens: 480000, completion_tokens: 96000, cached_prompt_tokens: 0, cache_write_prompt_tokens: 0, cost_micro_idr: 15_400_000, catalog_micro_idr: 15_400_000 },
    { model: "deepseek-v4-flash", billing_kind: "plan", requests: 80, prompt_tokens: 200000, completion_tokens: 30000, cached_prompt_tokens: 0, cache_write_prompt_tokens: 0, cost_micro_idr: 0, catalog_micro_idr: 8_000_000 },
    { model: "hy4-flash:free", billing_kind: "free", requests: 40, prompt_tokens: 52000, completion_tokens: 18000, cached_prompt_tokens: 0, cache_write_prompt_tokens: 0, cost_micro_idr: 0, catalog_micro_idr: 900_000 },
  ],
  total: { requests: 240, prompt_tokens: 732000, completion_tokens: 144000, cached_prompt_tokens: 0, cache_write_prompt_tokens: 0, cost_micro_idr: 15_400_000, catalog_micro_idr: 24_300_000 },
}

function stub(handler: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; auth: string | null; redirect?: string }[] = []
  setKenariFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push({ url: url.toString(), auth: new Headers(init?.headers).get("authorization"), redirect: init?.redirect })
    return handler(url, init ?? {})
  }) as typeof fetch)
  return calls
}

function jsonResponse(value: unknown, status = 200) {
  return Response.json(value, { status })
}

afterEach(() => setKenariFetchForTests(undefined))

test("maps balance, quota windows, and usage onto the neutral account model", async () => {
  const calls = stub((url) => {
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/account/quota") return jsonResponse(quota)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const { account } = await fetchKenariAccount("kn-test-secret")
  expect(account).toMatchObject({
    plan: "Indie",
    available: "Rp 24,998.50",
    balance: "Rp 25,000",
    reserved: "Rp 1.50",
    requests: "240",
    inputTokens: "732K",
    outputTokens: "144K",
    charge: "Rp 15.40",
    catalogValue: "Rp 24.30",
    currency: "IDR",
  })
  expect(account.windows).toEqual([expect.objectContaining({ label: "Weekly", percent: 16, used: "Rp 12,000", limit: "Rp 75,000" })])
  expect(account.models?.[0]).toEqual({ name: "deepseek-v4-flash", requests: "200", share: 83 })
  expect(calls).toHaveLength(3)
  expect(calls.every(call => call.auth === "Bearer kn-test-secret")).toBe(true)
  expect(calls.map(call => call.url)).toContain("https://kenari.id/v1/account/balance")
  expect(calls.map(call => call.url)).toContain("https://kenari.id/v1/account/quota")
  expect(calls.map(call => call.url)).toContain("https://kenari.id/v1/usage?range=30d")
})

test("restricted keys refuse balance and quota but still show their own usage", async () => {
  stub((url) => {
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({ error: { code: "restricted_key_not_allowed", message: "nope", type: "x" } }, 403)
  })
  const { account } = await fetchKenariAccount("kn-restricted")
  expect(account.plan).toBe("Restricted key")
  expect(account.available).toBeUndefined()
  expect(account.windows).toBeUndefined()
  expect(account.requests).toBe("240")
})

test("upstream 401 is surfaced as an error and the body is never included", async () => {
  stub(() => new Response("Invalid API key", { status: 401 }))
  await expect(fetchKenariAccount("kn-bad")).rejects.toThrowError("This key was rejected by Kenari")
  await expect(fetchKenariAccount("kn-bad").catch((error: unknown) => String(error))).resolves.not.toContain("Invalid API key")
})

test("network failures become sanitized errors without credential exposure", async () => {
  stub(() => { throw new Error("dial failed for kn-secret-value") })
  const message = await fetchKenariAccount("kn-secret-value").catch((error: unknown) => (error as Error).message)
  expect(message).toContain("timed out")
  expect(message).not.toContain("kn-secret-value")
})

test("sectioned failures preserve successful sections and report each failure", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/quota") return jsonResponse(quota)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({ error: { code: "internal_error", message: "hidden" } }, 500)
  })
  const { account, sections, sectionErrors, partial } = await fetchKenariAccount("kn-mixed")
  expect(partial).toBe(true)
  expect(sections.balance).toBe("unavailable")
  expect(sections.quota).toBe("success")
  expect(sections.usage).toBe("success")
  expect(sectionErrors).toHaveLength(1)
  expect(sectionErrors[0]).toMatchObject({ section: "balance", status: 500, code: "internal_error" })
  expect(JSON.stringify(sectionErrors)).not.toContain("hidden")
  expect(account.available).toBeUndefined()
  expect(account.plan).toBe("Indie")
  expect(account.requests).toBe("240")
})

test("429 balance failure is not dressed up as restricted", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/quota") return jsonResponse(quota)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({ error: { code: "rate_limit_exceeded", message: "slow" } }, 429)
  })
  const { account, sections, sectionErrors, partial } = await fetchKenariAccount("kn-limited")
  expect(partial).toBe(true)
  expect(sections.balance).toBe("unavailable")
  expect(sectionErrors[0]).toMatchObject({ section: "balance", status: 429, code: "rate_limit_exceeded" })
  expect(account.plan).toBe("Indie")
  expect(account.requests).toBe("240")
  expect(sectionErrors[0]?.message).toContain("rate-limiting")
})

test("usage window comes from response start/end, not request preset", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/account/quota") return jsonResponse(quota)
    if (url.pathname === "/v1/usage") return jsonResponse({ ...usage, start: 1790892000, end: 1791000000 })
    return jsonResponse({}, 404)
  })
  const { account } = await fetchKenariAccount("kn-window")
  expect(account.usageWindow).toEqual({ start: new Date(1790892000 * 1000).toISOString(), end: new Date(1791000000 * 1000).toISOString() })
  expect(account.usageScope).toBe("visible-to-key")
})

test("redirect responses are refused rather than followed", async () => {
  const calls = stub(() => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }))
  const message = await fetchKenariAccount("kn-redirect").catch((error: unknown) => (error as Error).message)
  expect(message).toContain("unexpected error")
  expect(calls.every((call) => call.redirect === "error")).toBe(true)
  expect(calls.every((call) => !call.url.includes("evil.example"))).toBe(true)
})

test("malicious upstream error codes are never echoed in the DTO", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/quota") return jsonResponse(quota)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({ error: { code: "kn-secret-echo<script>", message: "Evil payload", type: "x" } }, 500)
  })
  const { sectionErrors } = await fetchKenariAccount("kn-malicious-code")
  expect(sectionErrors[0]?.code).toBeUndefined()
  expect(JSON.stringify(sectionErrors)).not.toContain("kn-secret-echo")
  expect(JSON.stringify(sectionErrors)).not.toContain("Evil payload")
})

test("malformed JSON and dates preserve other sections without inventing window", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/balance") return new Response("not-json", { status: 200, headers: { "content-type": "text/plain" } })
    if (url.pathname === "/v1/account/quota") return jsonResponse(quota)
    if (url.pathname === "/v1/usage") return jsonResponse({ ...usage, start: "garbage", end: "still-garbage" })
    return jsonResponse({}, 404)
  })
  const { account, sections, sectionErrors, partial } = await fetchKenariAccount("kn-malformed")
  expect(partial).toBe(true)
  expect(sections.balance).toBe("unavailable")
  expect(sections.quota).toBe("success")
  expect(sections.usage).toBe("unavailable")
  expect(sectionErrors.map((error) => [error.section, error.code])).toEqual([["balance", "malformed_response"], ["usage", "malformed_response"]])
  expect(account.available).toBeUndefined()
  expect(account.plan).toBe("Indie")
  expect(account.requests).toBeUndefined()
  expect(account.usageWindow).toBeUndefined()
})

test("usage total with non-numeric requests fails only usage", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/account/quota") return jsonResponse(quota)
    if (url.pathname === "/v1/usage") return jsonResponse({ ...usage, total: { ...usage.total, requests: "not numeric" } })
    return jsonResponse({}, 404)
  })
  const { account, sections, sectionErrors } = await fetchKenariAccount("kn-bad-total")
  expect(sections).toEqual({ balance: "success", quota: "success", usage: "unavailable" })
  expect(sectionErrors[0]).toMatchObject({ section: "usage", status: 200, code: "malformed_response" })
  expect(account.available).toBe("Rp 24,998.50")
  expect(account.plan).toBe("Indie")
  expect(account.requests).toBeUndefined()
  expect(account.usageWindow).toBeUndefined()
})

test("usage total zero remains valid", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/account/quota") return jsonResponse(quota)
    if (url.pathname === "/v1/usage") return jsonResponse({ ...usage, data: [], total: { requests: 0, prompt_tokens: 0, completion_tokens: 0, cached_prompt_tokens: 0, cache_write_prompt_tokens: 0, cost_micro_idr: 0, catalog_micro_idr: 0 } })
    return jsonResponse({}, 404)
  })
  const { account, sections, sectionErrors } = await fetchKenariAccount("kn-zero-total")
  expect(sections.usage).toBe("success")
  expect(sectionErrors).toHaveLength(0)
  expect(account.requests).toBe("0")
})

test("quota plan empty object is malformed and preserves other sections", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/quota") return jsonResponse({ plan: {}, coupon: null, alert_pct: 80 })
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const { account, sections, sectionErrors } = await fetchKenariAccount("kn-empty-plan")
  expect(sections).toEqual({ balance: "success", quota: "unavailable", usage: "success" })
  expect(sectionErrors[0]).toMatchObject({ section: "quota", status: 200, code: "malformed_response" })
  expect(account.available).toBe("Rp 24,998.50")
  expect(account.requests).toBe("240")
  expect(account.plan).toBeUndefined()
})

test("HTTP 200 HTML fails all three sections and returns top-level error", async () => {
  stub(() => new Response("<html>Not the API</html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }))
  const result = await fetchKenariAccount("kn-html").catch((error: unknown) => error as Error)
  expect(result).toBeInstanceOf(Error)
  expect((result as Error).message).toContain("malformed")
})

test("quota windows reject raw JSON fraction Infinity and non-integer amounts as malformed", async () => {
  const quotaWithWindow = (patch: Record<string, unknown>) => jsonResponse({ plan: { name: "Indie", windows: { week: { used_rp: 1, budget_rp: 1000, ...patch } } }, coupon: null, alert_pct: 80 })
  const rawInfiniteFraction = `{"plan":{"name":"Indie","windows":{"week":{"used_rp":1,"budget_rp":1000,"used_frac":1e400}}},"coupon":null,"alert_pct":80}`
  const parsedInfiniteFraction = JSON.parse(rawInfiniteFraction) as { plan: { windows: { week: { used_frac: number } } } }
  expect(Number.isFinite(parsedInfiniteFraction.plan.windows.week.used_frac)).toBe(false)
  stub((url) => {
    if (url.pathname === "/v1/account/quota") return new Response(rawInfiniteFraction, { headers: { "content-type": "application/json" } })
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const infiniteFraction = await fetchKenariAccount("kn-infinite-fraction")
  expect(infiniteFraction.sections.quota).toBe("unavailable")
  expect(infiniteFraction.sectionErrors[0]).toMatchObject({ section: "quota", status: 200, code: "malformed_response" })

  stub((url) => {
    if (url.pathname === "/v1/account/quota") return quotaWithWindow({ used_rp: 1.5 })
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const fractionalUsed = await fetchKenariAccount("kn-fractional-used")
  expect(fractionalUsed.sections.quota).toBe("unavailable")
  expect(fractionalUsed.sectionErrors[0]).toMatchObject({ section: "quota", status: 200, code: "malformed_response" })

  stub((url) => {
    if (url.pathname === "/v1/account/quota") return quotaWithWindow({ budget_rp: 1000.5 })
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const fractionalBudget = await fetchKenariAccount("kn-fractional-budget")
  expect(fractionalBudget.sections.quota).toBe("unavailable")
  expect(fractionalBudget.sectionErrors[0]).toMatchObject({ section: "quota", status: 200, code: "malformed_response" })
})

test("quota windows reject negative amounts and non-numeric fractions but allow absent fraction", async () => {
  const quotaWithWindow = (patch: Record<string, unknown>) => jsonResponse({ plan: { name: "Indie", windows: { week: { used_rp: 1, budget_rp: 1000, ...patch } } }, coupon: null, alert_pct: 80 })
  stub((url) => {
    if (url.pathname === "/v1/account/quota") return quotaWithWindow({ budget_rp: -1 })
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const negative = await fetchKenariAccount("kn-negative-budget")
  expect(negative.sections.quota).toBe("unavailable")
  expect(negative.sectionErrors[0]).toMatchObject({ section: "quota", status: 200, code: "malformed_response" })

  stub((url) => {
    if (url.pathname === "/v1/account/quota") return quotaWithWindow({ used_rp: -5 })
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const negativeUsed = await fetchKenariAccount("kn-negative-used")
  expect(negativeUsed.sections.quota).toBe("unavailable")

  stub((url) => {
    if (url.pathname === "/v1/account/quota") return quotaWithWindow({ used_frac: "not numeric" })
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const badFraction = await fetchKenariAccount("kn-bad-fraction")
  expect(badFraction.sections.quota).toBe("unavailable")

  stub((url) => {
    if (url.pathname === "/v1/account/quota") return jsonResponse({ plan: { name: "Indie", windows: { week: { used_rp: 250, budget_rp: 1000 } } }, coupon: null, alert_pct: 80 })
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const absentFraction = await fetchKenariAccount("kn-absent-fraction")
  expect(absentFraction.sections.quota).toBe("success")
  expect(absentFraction.account.windows).toEqual([{ label: "Weekly", used: "Rp 250", limit: "Rp 1,000", percent: 25 }])
})

test("quota named plan with bad weekly window is malformed", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/quota") return jsonResponse({ plan: { name: "Indie", windows: { week: { budget_rp: "bad", used_rp: 1, used_frac: 0, resets_at: "2026-10-13T07:12:00Z" } } }, coupon: null, alert_pct: 80 })
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const { account, sections, sectionErrors } = await fetchKenariAccount("kn-bad-weekly-window")
  expect(sections).toEqual({ balance: "success", quota: "unavailable", usage: "success" })
  expect(sectionErrors[0]).toMatchObject({ section: "quota", status: 200, code: "malformed_response" })
  expect(account.available).toBe("Rp 24,998.50")
  expect(account.requests).toBe("240")
  expect(account.windows).toBeUndefined()
})

test("quota named plan with valid empty windows is accepted", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/quota") return jsonResponse({ plan: { name: "Indie", windows: {} }, coupon: null, alert_pct: 80 })
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const { account, sections, sectionErrors } = await fetchKenariAccount("kn-empty-windows")
  expect(sections.quota).toBe("success")
  expect(sectionErrors).toHaveLength(0)
  expect(account.plan).toBe("Indie")
  expect(account.windows).toBeUndefined()
  expect(account.currency).toBe("IDR")
})

test("one quota fetch rejection preserves balance and usage", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/quota") throw new Error("quota transport")
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const { account, sections, sectionErrors, partial } = await fetchKenariAccount("kn-quota-reject")
  expect(partial).toBe(true)
  expect(sections).toEqual({ balance: "success", quota: "unavailable", usage: "success" })
  expect(sectionErrors[0]).toMatchObject({ section: "quota", status: 0, code: "internal_error" })
  expect(account.available).toBe("Rp 24,998.50")
  expect(account.plan).toBeUndefined()
  expect(account.requests).toBe("240")
})

test("out-of-range usage timestamps preserve balance and quota without throwing", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/account/quota") return jsonResponse(quota)
    if (url.pathname === "/v1/usage") return jsonResponse({ ...usage, start: 999999999999999, end: 999999999999999 })
    return jsonResponse({}, 404)
  })
  const { account, sections, sectionErrors } = await fetchKenariAccount("kn-out-of-range")
  expect(sections).toEqual({ balance: "success", quota: "success", usage: "unavailable" })
  expect(sectionErrors[0]).toMatchObject({ section: "usage", status: 200, code: "malformed_response" })
  expect(account.available).toBe("Rp 24,998.50")
  expect(account.plan).toBe("Indie")
  expect(account.requests).toBeUndefined()
  expect(account.usageWindow).toBeUndefined()
})

test("restricted balance+quota with usage transport rejection surfaces usage failure, not restricted", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/balance") return jsonResponse({ error: { code: "restricted_key_not_allowed", message: "no", type: "x" } }, 403)
    if (url.pathname === "/v1/account/quota") return jsonResponse({ error: { code: "restricted_key_not_allowed", message: "no", type: "x" } }, 403)
    if (url.pathname === "/v1/usage") throw new Error("usage transport down")
    return jsonResponse({}, 404)
  })
  const result = await fetchKenariAccount("kn-restricted-transport").catch((error: unknown) => error as Error)
  expect(result).toBeInstanceOf(Error)
  expect((result as Error).message).toContain("timed out")
  expect((result as Error).message).not.toContain("restricted")
  expect((result as { status?: number }).status).toBe(0)
})

test("restricted balance+quota with malformed usage 200 surfaces usage failure, not restricted", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/balance") return jsonResponse({ error: { code: "restricted_key_not_allowed", message: "no", type: "x" } }, 403)
    if (url.pathname === "/v1/account/quota") return jsonResponse({ error: { code: "restricted_key_not_allowed", message: "no", type: "x" } }, 403)
    if (url.pathname === "/v1/usage") return new Response("<html>bad</html>", { status: 200, headers: { "content-type": "text/html" } })
    return jsonResponse({}, 404)
  })
  const result = await fetchKenariAccount("kn-restricted-malformed").catch((error: unknown) => error as Error)
  expect(result).toBeInstanceOf(Error)
  expect((result as Error).message).toContain("malformed")
  expect((result as Error).message).not.toContain("restricted")
})

test("restricted balance+quota with usage 503 surfaces usage failure, not restricted", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/balance") return jsonResponse({ error: { code: "restricted_key_not_allowed", message: "no", type: "x" } }, 403)
    if (url.pathname === "/v1/account/quota") return jsonResponse({ error: { code: "restricted_key_not_allowed", message: "no", type: "x" } }, 403)
    if (url.pathname === "/v1/usage") return jsonResponse({ error: { code: "internal_error", message: "oops" } }, 503)
    return jsonResponse({}, 404)
  })
  const result = await fetchKenariAccount("kn-restricted-503").catch((error: unknown) => error as Error)
  expect(result).toBeInstanceOf(Error)
  expect((result as Error).message).toContain("unexpected error")
  expect((result as Error).message).not.toContain("restricted")
  expect((result as { status?: number }).status).toBe(503)
})

test("restricted balance+quota with usage 429 reports rate limit", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/balance") return jsonResponse({ error: { code: "restricted_key_not_allowed", message: "no", type: "x" } }, 403)
    if (url.pathname === "/v1/account/quota") return jsonResponse({ error: { code: "restricted_key_not_allowed", message: "no", type: "x" } }, 403)
    if (url.pathname === "/v1/usage") return jsonResponse({ error: { code: "rate_limit_exceeded", message: "slow" } }, 429)
    return jsonResponse({}, 404)
  })
  const result = await fetchKenariAccount("kn-restricted-429").catch((error: unknown) => error as Error)
  expect(result).toBeInstanceOf(Error)
  expect((result as Error).message).toContain("rate-limiting")
})

test("restricted balance+quota with successful usage still preserves usage", async () => {
  stub((url) => {
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({ error: { code: "restricted_key_not_allowed", message: "no", type: "x" } }, 403)
  })
  const { account, sections, sectionErrors } = await fetchKenariAccount("kn-restricted-usage")
  expect(sections).toEqual({ balance: "unavailable", quota: "unavailable", usage: "success" })
  expect(sectionErrors).toHaveLength(2)
  expect(account.requests).toBe("240")
  expect(account.usageScope).toBe("visible-to-key")
})

test("explicit null plan is valid quota, malformed quota is distinct", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/quota") return jsonResponse({ plan: null, coupon: null, alert_pct: 80 })
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const { account, sections, sectionErrors } = await fetchKenariAccount("kn-null-plan")
  expect(sections.quota).toBe("success")
  expect(sectionErrors).toHaveLength(0)
  expect(account.plan).toBeUndefined()
  expect(account.windows).toBeUndefined()
  expect(account.currency).toBe("IDR")

  stub((url) => {
    if (url.pathname === "/v1/account/quota") return jsonResponse({ plan: "broken", coupon: null, alert_pct: 80 })
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    return jsonResponse({}, 404)
  })
  const malformed = await fetchKenariAccount("kn-broken-plan")
  expect(malformed.sections.quota).toBe("unavailable")
  expect(malformed.sectionErrors[0]).toMatchObject({ section: "quota", status: 200, code: "malformed_response" })
})

test("bad quota dates do not fail balance or usage", async () => {
  stub((url) => {
    if (url.pathname === "/v1/account/balance") return jsonResponse(balance)
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    if (url.pathname === "/v1/account/quota") {
      return jsonResponse({ plan: { name: "Indie", windows: { week: { budget_rp: 75000, used_rp: 1, remaining_rp: 74999, used_frac: 0, resets_at: "not-a-date" } } }, coupon: null, alert_pct: 80 })
    }
    return jsonResponse({}, 404)
  })
  const { account, sections } = await fetchKenariAccount("kn-bad-date")
  expect(sections).toEqual({ balance: "success", quota: "success", usage: "success" })
  expect(account.available).toBe("Rp 24,998.50")
  expect(account.windows?.[0]?.resets).toBeUndefined()
})

test("usage scope is not inferred from balance/quota refusal alone", async () => {
  stub((url) => {
    if (url.pathname === "/v1/usage") return jsonResponse(usage)
    if (url.pathname === "/v1/account/balance") return jsonResponse({ error: { code: "shared_key_not_allowed", message: "no", type: "x" } }, 403)
    if (url.pathname === "/v1/account/quota") return jsonResponse({ error: { code: "rate_limit_exceeded", message: "slow" } }, 429)
    return jsonResponse({}, 404)
  })
  const { account } = await fetchKenariAccount("kn-unknown-scope")
  expect(account.usageScope).toBe("visible-to-key")
  expect(account.requests).toBe("240")
})

test("all sections invalid yields a top-level error", async () => {
  stub(() => jsonResponse({ error: { code: "internal_error", message: "oops" } }, 500))
  await expect(fetchKenariAccount("kn-all-bad")).rejects.toThrowError("unexpected error")
})
