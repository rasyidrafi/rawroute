// bun run --no-env-file tests/diagnostics/gateway-dispatch-perf.ts [samples=400] [concurrency=1,8]
import { AsyncLocalStorage } from "node:async_hooks"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const samples = Number(process.argv[2] ?? 400)
const concurrencyLevels = (process.argv[3] ?? "1,8").split(",").map(Number)
if (!Number.isSafeInteger(samples) || samples < 1 || samples > 20_000 || concurrencyLevels.some(n => !Number.isSafeInteger(n) || n < 1 || n > Math.min(64, samples))) {
  throw new Error("Expected 1–20000 samples and comma-separated concurrency levels between 1 and min(samples, 64)")
}

const upstreamUrl = "https://responses.bench.invalid/v1/responses"
const upstreamKey = "synthetic-bench-upstream"
const upstreamModel = "synthetic-mini"
const upstreamBody = JSON.stringify({
  id: "resp_benchmark", object: "response", status: "completed", model: upstreamModel,
  output: [{ id: "msg_benchmark", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "The checkout handler timed out.", annotations: [] }] }],
  usage: { input_tokens: 120, output_tokens: 12, total_tokens: 132 },
})

type Trace = { received: number; dispatchMs?: number; calls: number; model?: unknown; tools?: unknown }
const traces = new AsyncLocalStorage<Trace>()
const localFetch = globalThis.fetch
let unexpectedNetwork: Error | undefined
function rejectNetwork(target: unknown): never {
  unexpectedNetwork = new Error(`Unexpected network access: ${String(target)}`)
  throw unexpectedNetwork
}
globalThis.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
  const dispatched = performance.now()
  const trace = traces.getStore()
  if (!trace || String(input) !== upstreamUrl || init?.method !== "POST") rejectNetwork(input)
  if (trace.calls++ === 0) trace.dispatchMs = dispatched - trace.received
  if (new Headers(init.headers).get("authorization") !== `Bearer ${upstreamKey}`) throw new Error("Wrong fixture provider credential")
  const outbound = init.body
  if (typeof outbound !== "string" && !(outbound instanceof Uint8Array)) throw new Error("Expected serialized JSON at dispatch")
  const body = JSON.parse(typeof outbound === "string" ? outbound : new TextDecoder().decode(outbound))
  trace.model = body.model
  trace.tools = body.tools
  return Promise.resolve(new Response(upstreamBody, { headers: { "content-type": "application/json" } }))
}, { preconnect: rejectNetwork })

const directory = mkdtempSync(join(tmpdir(), "rawroute-dispatch-"))
Object.assign(process.env, {
  NODE_ENV: "development",
  STORAGE_BACKEND: "sqlite",
  RAWROUTE_DATA_DIR: directory,
  SQLITE_PATH: join(directory, "gateway.sqlite"),
  TIMEZONE: "UTC",
})

const run = async () => {
  const { apiRoutes } = await import("../../apps/console/src/server/routes")
  const gatewayRoute = apiRoutes["/v1/*"]
  if (!gatewayRoute) throw new Error("Missing production /v1/* route")
  const { closeLocalDatabase } = await import("@rawroute/platform/server/database")
  const { drainBackgroundTasks } = await import("@rawroute/platform/server/background-tasks")
  const { createWorkspace } = await import("@rawroute/platform/server/runtime")
  const { runInWorkspace } = await import("@rawroute/platform/server/workspace-context")
  const { upsertBudget } = await import("../../packages/gateway-ai/src/server/analytics")
  const { saveModelPricingVersion } = await import("../../packages/gateway-ai/src/server/model-pricing")
  const { createApiKey, upsertAlias, upsertCombo, upsertModel, upsertProvider, upsertProviderApiKey } = await import("../../packages/gateway-ai/src/server/store")

  try {
    const workspace = await createWorkspace("Gateway dispatch benchmark")
    const { key, budgetKey, modelId, alias, combo } = await runInWorkspace(workspace, async () => {
      const modelId = "bench-a/mini"
      const alias = "incident-review"
      const combo = "incident-router"
      for (const prefix of ["bench-a", "bench-b", "bench-c", "bench-d"]) {
        const provider = await upsertProvider({ name: prefix, prefix, baseUrl: prefix === "bench-a" ? "https://responses.bench.invalid/v1" : `https://${prefix}.bench.invalid/v1`, protocol: "openai-responses", authType: "bearer", enabled: true })
        await upsertProviderApiKey(provider.id, { name: "Synthetic primary", key: upstreamKey, enabled: true })
        for (const suffix of ["mini", "standard", "large", "reasoning", "legacy", "fast", "long", "code"]) {
          const model = await upsertModel(provider.id, { name: suffix, gatewayModelId: `${prefix}/${suffix}`, upstreamModel: `synthetic-${suffix}`, enabled: true })
          if (model.gatewayModelId === modelId) await saveModelPricingVersion({ modelId: model.id, rates: { inputMicrosPerMillion: 300_000, outputMicrosPerMillion: 1_200_000, cacheReadMicrosPerMillion: 30_000, cacheCreationMicrosPerMillion: 0 }, contextTiers: [], serviceTiers: [] })
        }
      }
      await upsertAlias({ alias, name: "Incident review", targetModelId: modelId })
      await upsertCombo({ combo, name: "Incident router", members: [{ modelId }, { modelId: "bench-b/mini" }] })
      const key = await createApiKey("Unbudgeted fixture key")
      const budgetKey = await createApiKey("Budgeted fixture key")
      await upsertBudget({ apiKeyId: budgetKey.id, enabled: true, weeklyLimitMicros: 1_000_000_000_000 })
      return { key: key.key, budgetKey: budgetKey.key, modelId, alias, combo }
    })

    const shortInput = "Summarize the checkout worker timeout and suggest the next diagnostic."
    const ticket = Array.from({ length: 160 }, (_, i) => `${i + 1}: checkout-worker request=${2000 + i} region=iad attempt=${i % 3 + 1} duration_ms=${i % 7 ? 120 + i : 5000} outcome=${i % 7 ? "ok" : "deadline_exceeded"}; backend=inventory-reservation`).join("\n")
    const messages = [{ role: "system", content: "You are an on-call analyst. Ground conclusions in the incident log." }, { role: "user", content: `${shortInput}\n\n${ticket}` }]
    const tool = { name: "lookup_deploy", description: "Look up the deployment active for a service and region.", parameters: { type: "object", properties: { service: { type: "string" }, region: { type: "string" } }, required: ["service", "region"], additionalProperties: false } }
    const fixtures = [
      { name: "responses-direct-short", path: "/v1/responses", key, payload: { model: modelId, input: shortInput, max_output_tokens: 128 }, tools: false },
      { name: "responses-direct-tools", path: "/v1/responses", key, payload: { model: modelId, input: messages, tools: [{ type: "function", ...tool }], max_output_tokens: 512 }, tools: true },
      { name: "chat-alias-to-responses-tools", path: "/v1/chat/completions", key, payload: { model: alias, messages, tools: [{ type: "function", function: tool }], max_completion_tokens: 512 }, tools: true },
      { name: "responses-combo-budget-short", path: "/v1/responses", key: budgetKey, payload: { model: combo, input: shortInput, max_output_tokens: 128 }, tools: false },
      { name: "responses-direct-long", path: "/v1/responses", key, payload: { model: modelId, input: ticket.repeat(16), max_output_tokens: 512 }, tools: false },
    ]

    let sequence = 0
    const measurements = new Map<string, Trace>()
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        "/v1/*": (request, server) => {
          const received = performance.now()
          const id = request.headers.get("x-bench-id")
          if (!id) return new Response(null, { status: 400 })
          const trace: Trace = { received, calls: 0 }
          measurements.set(id, trace)
          return traces.run(trace, () => gatewayRoute(request, server))
        },
      },
    })

    try {
      console.log(JSON.stringify({ benchmark: "gateway-dispatch", bun: Bun.version, sqlite: "fresh file", start: "Bun /v1/* route entry, before production platform wrapper", stop: "first upstream fetch invocation", inbound: "loopback", upstream: "fixture", units: "ms", samples, concurrencyLevels }))
      for (const fixture of fixtures) {
        const body = JSON.stringify(fixture.payload)
        const url = new URL(fixture.path, server.url)
        async function send() {
          const id = String(++sequence)
          const response = await localFetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${fixture.key}`, "content-type": "application/json", "x-bench-id": id }, body })
          const result = await response.text()
          const trace = measurements.get(id)
          measurements.delete(id)
          if (unexpectedNetwork) throw unexpectedNetwork
          if (!response.ok || trace?.calls !== 1 || trace.dispatchMs === undefined || trace.model !== upstreamModel) {
            throw new Error(`${fixture.name}: expected one successful ${upstreamModel} dispatch; status=${response.status}, calls=${trace?.calls}, model=${String(trace?.model)}, body=${result.slice(0, 500)}`)
          }
          if (fixture.tools && (!Array.isArray(trace.tools) || trace.tools[0]?.name !== tool.name)) throw new Error(`${fixture.name}: expected translated upstream tool`)
          return trace.dispatchMs
        }
        async function collect(count: number, concurrency: number) {
          const values: number[] = []
          let cursor = 0
          await Promise.all(Array.from({ length: concurrency }, async () => {
            for (let index = cursor++; index < count; index = cursor++) values.push(await send())
          }))
          await drainBackgroundTasks()
          return values
        }
        for (const concurrency of concurrencyLevels) {
          const warmup = Math.max(40, concurrency * 4)
          await collect(warmup, concurrency)
          const values = await collect(samples, concurrency)
          values.sort((a, b) => a - b)
          const percentile = (p: number) => Number(values[Math.ceil(p * values.length) - 1]!.toFixed(3))
          console.log(JSON.stringify({ fixture: fixture.name, bytes: Buffer.byteLength(body), concurrency, warmup, samples: values.length, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) }))
        }
      }
    } finally {
      await server.stop(true)
    }
  } finally {
    await drainBackgroundTasks()
    await closeLocalDatabase()
  }
}

try {
  await run()
} finally {
  globalThis.fetch = localFetch
  rmSync(directory, { recursive: true, force: true })
}
