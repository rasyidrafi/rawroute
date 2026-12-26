import { z } from "zod"
import type { UsageEvent } from "../contracts/domain"
import { groupRequestLogEvents, requestLogComplete } from "../contracts/request-logs"

const instant = z.string().datetime().refine(value => new Date(value).toISOString() === value)
const filters = z.object({ from: instant, to: instant, status: z.enum(["all", "success", "failed", "recovered", "incomplete"]), model: z.string().max(512), key: z.string().max(512) })
const cursorSchema = filters.extend({ workspace: z.string(), at: instant, id: z.string().min(1).max(512) }).strict()
export type RequestLogQuery = z.infer<typeof filters> & { upstream?: string; after?: { at: string; id: string } }

/** Cursors freeze the selected range and cannot be reused with other filters or workspaces. */
export function parseRequestLogQuery(params: URLSearchParams, workspace: string): RequestLogQuery {
  if ([...params.keys()].some(key => !["from", "to", "status", "model", "key", "cursor"].includes(key)) || [...params.keys()].some(key => params.getAll(key).length !== 1)) throw new Error("Invalid request log parameters")
  const parsed = filters.parse({ from: params.get("from"), to: params.get("to"), status: params.get("status") ?? "all", model: params.get("model") ?? "", key: params.get("key") ?? "" })
  if (parsed.from >= parsed.to) throw new Error("Invalid date range")
  const encoded = params.get("cursor")
  if (encoded === null) return parsed
  if (encoded.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error("Invalid cursor")
  const cursor = cursorSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString()))
  if (cursor.workspace !== workspace || cursor.from !== parsed.from || cursor.to !== parsed.to || cursor.status !== parsed.status || cursor.model !== parsed.model || cursor.key !== parsed.key || cursor.at < parsed.from || cursor.at >= parsed.to) throw new Error("Cursor does not match the selected workspace or filters")
  return { ...parsed, after: { at: cursor.at, id: cursor.id } }
}

export function requestLogCursor(query: RequestLogQuery, workspace: string, event: UsageEvent) {
  return Buffer.from(JSON.stringify({ from: query.from, to: query.to, status: query.status, model: query.model, key: query.key, workspace, at: event.completedAt, id: event.id })).toString("base64url")
}

function compareLatest(a: UsageEvent, b: UsageEvent) {
  return b.completedAt.localeCompare(a.completedAt) || a.id.localeCompare(b.id)
}

export function requestLogLatest(events: UsageEvent[]) {
  let latest = events[0]!
  for (let i = 1; i < events.length; i++) {
    if (compareLatest(events[i]!, latest) < 0) latest = events[i]!
  }
  return latest
}

export function selectRequestLogGroups(events: UsageEvent[], query: RequestLogQuery) {
  const limit = 26 // 25 requests plus the next-page probe
  const page: { latest: UsageEvent; attempts: UsageEvent[] }[] = []
  const candidates = events.filter(event => event.completedAt < query.to && (!query.key || event.gatewayKeyId === query.key))
  for (const attempts of groupRequestLogEvents(candidates)) {
    const latest = requestLogLatest(attempts)
    if (latest.completedAt < query.from) continue
    if (query.after && !(latest.completedAt < query.after.at || latest.completedAt === query.after.at && latest.id > query.after.id)) continue
    if (page.length === limit && compareLatest(latest, page[limit - 1]!.latest) >= 0) continue
    if (query.model && !attempts.some(event => [event.gatewayModelId, event.requestedModel, event.routing?.modelId].some(id => id === query.model || (query.upstream && id === query.upstream)))) continue
    const final = attempts.at(-1)!
    const complete = requestLogComplete(final)
    const success = final.status >= 200 && final.status < 300
    if (query.status === "incomplete" && complete) continue
    if (query.status === "failed" && (!complete || success)) continue
    if ((query.status === "success" || query.status === "recovered") && (!complete || !success)) continue
    if (query.status === "recovered" && !attempts.some(event => event.status < 200 || event.status >= 300)) continue

    // Insert after equal groups to preserve stable ordering without sorting the entire history.
    let low = 0, high = page.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (compareLatest(latest, page[mid]!.latest) < 0) high = mid
      else low = mid + 1
    }
    page.splice(low, 0, { latest, attempts })
    if (page.length > limit) page.pop()
  }
  return page.flatMap(group => group.attempts)
}
