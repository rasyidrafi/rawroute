import type { BunRequest, Server } from "bun"

import { getWorkspace, isAuthenticated, readMeta } from "./runtime"
import { jsonError } from "@rawroute/observability/contracts/http"

import { runInWorkspace, runWithoutWorkspace } from "./workspace-context"
import { runInRequest, requestContext } from "@rawroute/observability/server/request-context"
import { recordLog } from "@rawroute/observability/server/recorder"
import { runWithAuditIdentity } from "@rawroute/observability/server/audit-context"

import type { HttpMethod, RouteAccess, RouteHandler, RouteOptions } from "../contracts/http"

/** Auth policy remains explicit at registration; global requests never inherit a workspace. */
export function apiRoute<Params extends Record<string, string>>(
  handlers: Partial<Record<HttpMethod, RouteHandler<Params>>>, access: RouteAccess, route?: string, options: RouteOptions = {},
) {
  const allowed = new Set(Object.keys(handlers))
  if (handlers.GET) allowed.add("HEAD")
  allowed.add("OPTIONS")
  const allow = [...allowed].sort().join(", ")

  const gateway = access === "gateway"
  const protectedRoute = access === "session" || access === "workspace" || access === "explicit-workspace"
  const auditIdentity = gateway ? "gateway" : access === "public" ? "anonymous" : "administrator"
  // Polling and telemetry must not recursively generate their own history.
  const omitLog = options.operationalLog === "omit"
  const { idleTimeout, idleTimeoutMethods, allowInitialPassword } = options

  async function invoke(request: BunRequest<string>, method: HttpMethod, started: number, server?: Server<undefined>) {
    try {
      const handler = handlers[method] || (method === "HEAD" ? handlers.GET : undefined)
      if (!handler) return new Response(null, { status: 405, headers: { allow } })
      if (idleTimeout === 0 && (!idleTimeoutMethods || idleTimeoutMethods.includes(method))) server?.timeout(request, 0)
      const response = await runWithAuditIdentity(auditIdentity, requestContext().requestId!, () => handler(request, request.params as Params))
      if (!gateway && !omitLog && ((method !== "GET" && method !== "HEAD") || response.status >= 400)) {
        recordLog("http.request.completed", { route, method, status: response.status, durationMs: Math.round(performance.now() - started), succeeded: response.ok }, { level: response.status >= 500 ? "error" : response.status >= 400 ? "warn" : "info" })
      }
      return response
    } catch {
      recordLog("http.request.failed", { route, method, status: 500, durationMs: Math.round(performance.now() - started) }, { level: "error" })
      return jsonError("Internal server error.", 500)
    }
  }

  function reject(method: HttpMethod, message: string, status: number) {
    if (!omitLog) recordLog("http.request.rejected", { route, status, method }, { level: "warn" })
    return jsonError(message, status)
  }

  async function dispatch(request: BunRequest<string>, method: HttpMethod, server?: Server<undefined>) {
    const started = performance.now()
    try {
      let response: Response
      if (protectedRoute) {
        if (!(await isAuthenticated(request))) return reject(method, "Unauthorized", 401)
        if (!allowInitialPassword && (await readMeta()).admin.mustChangePassword) return reject(method, "Change the initial administrator password first.", 403)
        if (access === "session") response = await invoke(request, method, started, server)
        else {
          const selected = request.headers.get("x-rawroute-workspace-id")?.trim()
          if (!selected || !/^[a-zA-Z0-9_-]{1,128}$/.test(selected)) return reject(method, "A valid workspace is required.", 400)
          const workspace = await getWorkspace(selected)
          if (!workspace) return reject(method, "Workspace not found.", 404)
          if (workspace.status !== "active") return reject(method, "Workspace is unavailable.", 409)
          response = await runInWorkspace(workspace, () => invoke(request, method, started, server))
        }
        if (!response.headers.has("cache-control")) response.headers.set("cache-control", "private, no-store")
      } else {
        if (gateway) server?.timeout(request, 0)
        response = await invoke(request, method, started, server)
      }
      if (!gateway) response.headers.set("x-request-id", requestContext().requestId!)
      if (method === "HEAD" && !handlers.HEAD) {
        await response.body?.cancel()
        return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers })
      }
      return response
    } catch {
      recordLog("http.request.failed", { route, method, status: 500 }, { level: "error" })
      return jsonError("Internal server error.", 500)
    }
  }

  return (request: BunRequest<string>, server?: Server<undefined>): Promise<Response> => {
    const method = request.method as HttpMethod
    // Automatic method responses never invoke a handler or emit request logs.
    if (!allowed.has(method)) return Promise.resolve(new Response(null, { status: 405, headers: { allow } }))
    if (method === "OPTIONS" && !handlers.OPTIONS) return Promise.resolve(new Response(null, { status: 204, headers: { allow } }))
    return runWithoutWorkspace(() => runInRequest(() => dispatch(request, method, server)))
  }
}
