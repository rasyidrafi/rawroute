import { jsonError } from "@rawroute/observability/contracts/http"

const maxBodyBytes = 8 * 1024

export async function readSmallJson(request: Request): Promise<Record<string, unknown> | null> {
  const declaredLength = request.headers.get("content-length")
  if (declaredLength && Number(declaredLength) > maxBodyBytes) throw new Error("SYNC_BODY_TOO_LARGE")
  if (!request.body) return null

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBodyBytes) {
        await reader.cancel()
        throw new Error("SYNC_BODY_TOO_LARGE")
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  try {
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

export function linkedServerError(error: unknown, fallback: string) {
  const code = error instanceof Error ? error.message : ""
  if (code === "SYNC_BODY_TOO_LARGE") return jsonError("Request is too large.", 413)
  if (code === "SYNC_RATE_LIMIT") return jsonError("Too many pairing attempts. Try again shortly.", 429)
  if (code === "SYNC_PUBLIC_ORIGIN_REQUIRED") return jsonError("A public HTTPS origin is required to create a pairing link.", 503)
  if (["SYNC_INVITE_INVALID", "SYNC_PUBLIC_ORIGIN_INVALID", "SYNC_ORIGIN_INVALID", "SYNC_DNS_NON_PUBLIC", "SYNC_SELF_LINK", "SYNC_PAIR_INVALID"].includes(code)) return jsonError("The pairing link is invalid or unavailable.", 400)
  if (["SYNC_INVITE_EXPIRED", "SYNC_INVITE_USED", "SYNC_ALREADY_LINKED", "SYNC_LINK_REVOKED", "SYNC_REVOKED"].includes(code)) return jsonError("This server link can no longer be used.", 409)
  return jsonError(fallback, 502)
}
