process.env.RAWROUTE_BRIDGE_SOCKET = "/tmp/mock-account.sock"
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
  if (url.origin === "https://codex-reset.com") return Response.json(url.pathname === "/api/feed" ? { banked_observations: [] } : { last_reset_at: "2026-12-12T04:00:02Z", probabilities: { rounded_24h: 11, rounded_48h: 22 } })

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
    if (url.pathname === "/backend-api/codex/images/generations" && method === "POST") {
      const headers = new Headers(init?.headers)
      if (headers.get("authorization") !== "Bearer e2e-access-token" || headers.get("chatgpt-account-id") !== "acct-e2e-codex") {
        return Response.json({ error: "unauthorized" }, { status: 401 })
      }
      const data = JSON.parse(String(init?.body))
      if (data.model !== "gpt-image-2" || data.prompt !== "A blue circle" || data.size !== "1024x1024") {
        return Response.json({ error: "bad image payload" }, { status: 400 })
      }
      const image = { b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRk8AAAAASUVORK5CYII=" }
      if (data.stream === true) return new Response(`event: image_generation.completed\ndata: ${JSON.stringify({ type: "image_generation.completed", ...image })}\n\n`, { headers: { "content-type": "text/event-stream" } })
      return Response.json({ created: 1780000000, data: [image], size: data.size })
    }
    if (url.pathname === "/backend-api/subscriptions") return Response.json({ is_active: true, is_delinquent: false, active_until: "2099-12-30T00:00:00Z" })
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

  if (url.href === "http://localhost/v1/account/providers") return Response.json([
    { id: "kenari", name: "Kenari", hostname: "kenari.id", credential: "inference" as const, rules: [{ path: "/v1", protocols: ["openai-chat"], auth: ["bearer"] }] },
    { id: "tokenharbor", name: "Token Harbor", hostname: "tokenharbor.ai", credential: "inference" as const, rules: [{ path: "/", protocols: ["anthropic-messages"], auth: ["x-api-key"] }] },
  ])
  if (url.href === "http://localhost/v1/account" && method === "POST") {
    const headers = new Headers(init?.headers)
    const auth = headers.get("authorization")
    if (headers.get("x-account-provider") === "tokenharbor") {
      if (auth !== "Bearer harbor-browser-test") return Response.json({}, { status: 401 })
      if (++tokenHarborCalls === 2) return Response.json({ message: "Token Harbor denied access. Verify the account email and try again." }, { status: 502 })
      return Response.json({ account: { windows: [{ label: "Free models", percent: 100 }] },
        sections: { quota: "success", balance: "unavailable", usage: "unavailable" }, sectionErrors: [], partial: false })
    }
    const marker = auth === "Bearer kn-e2e-test-secret" ? 0 : auth === "Bearer kn-second-e2e" ? 1 : auth === "Bearer kn-replaced-secret" ? 3 : auth === "Bearer kn-first-should-map-first" ? 0 : 2
    const suffix = marker === 0 ? "" : `-e2e-${marker}`
    return Response.json({
      provenance: { quota: { access: "inference", scope: "account", capturedAt: new Date().toISOString() } },
      account: { currency: "IDR", available: 5 + marker, balance: 5 + marker, reserved: 0,
        plan: `Indie${suffix}`, windows: [{ label: "Weekly", percent: 16, used: 12000, limit: 75000 }],
        requests: 10, models: [{ name: `deepseek-v4-flash${suffix}`, requests: 10, share: 100 }] },
      sections: { quota: "success", balance: "success", usage: "success" }, sectionErrors: [], partial: false,
    })
  }

  return realFetch(input, init)
}) as typeof fetch
