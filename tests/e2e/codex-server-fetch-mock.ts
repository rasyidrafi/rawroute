const realFetch = globalThis.fetch.bind(globalThis)
let tokenHarborCalls = 0

function fakeIdToken() {
  const payload = Buffer.from(JSON.stringify({
    email: "codex@example.com",
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-e2e-codex", plan_type: "pro" },
  })).toString("base64url")
  return `eyJhbGciOiJub25lIn0.${payload}.signature`
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase()

  if (url.href === "https://models.dev/experimental/v2.0/api.json") {
    return Response.json({ vendor: { name: "Vendor", models: {
      model: { name: "Default name" },
      extra: { name: "Additional model", cost: { text: { input: { price: 1 }, output: { price: 2 } } } },
    } } })
  }

  if (url.origin === "https://auth.openai.com" && url.pathname === "/oauth/token" && method === "POST") {
    const body = new URLSearchParams(typeof init?.body === "string" ? init.body : "")
    if (body.get("grant_type") !== "authorization_code" || body.get("code") !== "e2e-code") {
      return Response.json({ error: "invalid_grant" }, { status: 400 })
    }
    return Response.json({ access_token: "e2e-access-token", refresh_token: "e2e-refresh-token", id_token: fakeIdToken(), expires_in: 3600 })
  }

  if (url.origin === "https://chatgpt.com") {
    if (url.pathname === "/backend-api/codex/models" && method === "GET") {
      return Response.json({ models: [{ slug: "gpt-5.4", display_name: "GPT 5.4", visibility: "list", supported_in_api: true }] })
    }
    if (url.pathname === "/backend-api/wham/usage" && method === "GET") {
      return Response.json({
        plan_type: "pro",
        rate_limit: {
          primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: Math.floor(Date.now() / 1000) + 18_000 },
          secondary_window: { used_percent: 100, limit_window_seconds: 604_800, reset_at: Math.floor(Date.now() / 1000) + 604_800 },
        },
      })
    }
    if (url.pathname === "/backend-api/wham/rate-limit-reset-credits" && method === "GET") {
      return Response.json({ credits: [{ id: "e2e-reset-credit", status: "available", expires_at: "2099-11-06T22:59:00Z" }] })
    }
    if (url.pathname === "/backend-api/wham/rate-limit-reset-credits/consume" && method === "POST") {
      return Response.json({ ok: true })
    }
  }

  if (url.origin === "https://tokenharbor.ai" && url.pathname === "/api/cli/free-tier" && method === "GET") {
    const auth = new Headers(init?.headers).get("authorization")
    if (auth !== "Bearer harbor-browser-test") return Response.json({ error: "unauthorized" }, { status: 401 })
    tokenHarborCalls++
    if (tokenHarborCalls === 2) return Response.json({ error: "email_verification_required", message: "Verify email" }, { status: 403 })
    return Response.json({ on_plan: false, plan_name: null, plan_used_pct: 0, plan_exhausted: false, used_pct: 100, exhausted: false, models_enabled: true, activated: true, reset_at: null })
  }

  if (url.origin === "https://kenari.id") {
    const auth = new Headers(init?.headers).get("authorization")
    const marker = auth === "Bearer kn-e2e-test-secret" ? 0 : auth === "Bearer kn-second-e2e" ? 1 : auth === "Bearer kn-replaced-secret" ? 3 : auth === "Bearer kn-first-should-map-first" ? 0 : 2
    const suffix = marker === 0 ? "" : `-e2e-${marker}`
    const available = (5000000 + marker * 1000000)
    if (url.pathname === "/v1/account/balance" && method === "GET") {
      return Response.json({ object: "account.balance", balance_micro_idr: available, reserved_micro_idr: 0, available_micro_idr: available, currency: "IDR" })
    }
    if (url.pathname === "/v1/account/quota" && method === "GET") {
      const used = 12000 + marker * 3000
      return Response.json({ plan: { name: `Indie${suffix}`, windows: { week: { budget_rp: 75000, used_rp: used, remaining_rp: 75000 - used, used_frac: used / 75000, resets_at: "2026-10-13T07:12:00Z" } } }, coupon: null, alert_pct: 80 })
    }
    if (url.pathname === "/v1/usage" && method === "GET") {
      return Response.json({
        object: "usage.summary", start: 0, end: 0,
        data: [{ model: `deepseek-v4-flash${suffix}`, billing_kind: "payg", requests: 10 + marker * 7, prompt_tokens: 1000, completion_tokens: 500, cached_prompt_tokens: 0, cache_write_prompt_tokens: 0, cost_micro_idr: 1000000 + marker * 250000, catalog_micro_idr: 1000000 + marker * 250000 }],
        total: { requests: 10 + marker * 7, prompt_tokens: 1000, completion_tokens: 500, cached_prompt_tokens: 0, cache_write_prompt_tokens: 0, cost_micro_idr: 1000000 + marker * 250000, catalog_micro_idr: 1000000 + marker * 250000 },
      })
    }
    return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 })
  }

  return realFetch(input, init)
}) as typeof fetch
