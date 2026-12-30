import { decodePayload } from "@zenmux/rosetta-ai/rawroute"

type UpstreamFailureDetails = { errorCode?: string; retrySeconds?: number }

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function retryHint(value: unknown): number | undefined {
  if (typeof value === "number")
    return Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined
  if (typeof value !== "string") return undefined
  const match = /^(?:0|[1-9]\d*)(?:\.(\d+))?$/.exec(value)
  if (!match) return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > Number.MAX_SAFE_INTEGER) return undefined
  if (parsed === Number.MAX_SAFE_INTEGER && /[1-9]/.test(match[1] ?? "")) return undefined
  return parsed
}

/** Keep fractional seconds until the HTTP response is written. */
export function bodyRetryAfterMs(payload: Record<string, unknown> | undefined, now = Date.now()) {
  const error = record(payload?.error)
  const reset = retryHint(error?.resets_at)
  const resetMs = reset !== undefined && reset * 1_000 > now
    ? reset * 1_000 - now
    : (retryHint(error?.resets_in_seconds) ?? Infinity) * 1_000
  const retry = retryHint(error?.retry_after) ?? retryHint(payload?.retry_after)
  // A long quota window need not delay a shorter explicit retry instruction.
  const delay = Math.min(resetMs, (retry ?? Infinity) * 1_000)
  if (Number.isFinite(delay)) return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(delay))
}

/** Read safe error codes and strict retry hints from a decoded provider payload. */
export function upstreamFailureDetails(payload: Record<string, unknown> | undefined, now = Date.now()): UpstreamFailureDetails {
  const result: UpstreamFailureDetails = {}
  const error = record(payload?.error)
  const code = error?.code || error?.type
  if (typeof code === "string" && /^[a-zA-Z0-9_:-]{1,80}$/.test(code) && !/sk-/i.test(code)) result.errorCode = code
  const delay = bodyRetryAfterMs(payload, now)
  if (delay !== undefined) result.retrySeconds = Math.ceil(delay / 1_000)
  return result
}

/** Keep explicit client retry instructions consistent without changing reported quota reset times. */
export function limitBodyRetryAfter(payload: Record<string, unknown>, seconds: number) {
  let changed = false
  for (const source of [payload, record(payload.error)]) {
    if (!source || (retryHint(source.retry_after) ?? 0) <= seconds) continue
    source.retry_after = typeof source.retry_after === "string" ? String(seconds) : seconds
    changed = true
  }
  return changed
}

/** Read a bounded JSON error without logging provider messages or request content. */
export async function upstreamFailure(response: Response) {
  const result: UpstreamFailureDetails = {}
  const reader = response.clone().body?.getReader()
  if (!reader) return result
  const decoder = new TextDecoder()
  let text = ""
  const deadline = Date.now() + 250
  try {
    while (text.length < 8192) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const chunk = await Promise.race([reader.read(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), Math.max(1, deadline - Date.now()))
      })]).finally(() => clearTimeout(timer))
      if (chunk.done) break
      text += decoder.decode(chunk.value, { stream: true })
    }
    if (text.length >= 8192) return result
    return upstreamFailureDetails(decodePayload(text))
  } catch {
    // An opaque or streaming error must not prevent fallback.
  } finally {
    void reader.cancel().catch(() => undefined)
  }
  return result
}
