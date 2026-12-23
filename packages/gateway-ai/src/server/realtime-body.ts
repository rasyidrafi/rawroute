export async function boundedBody(request: Request | Response, limit: number, signal?: AbortSignal) {
  const reader = request.body?.getReader()
  if (!reader) return
  const abort = () => { void reader.cancel(signal?.reason).catch(() => undefined) }
  if (signal?.aborted) abort()
  else signal?.addEventListener("abort", abort, { once: true })
  try {
    let length = 0
    const chunks: Uint8Array[] = []
    while (true) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) return Buffer.concat(chunks)
      length += value.byteLength
      if (length > limit) { void reader.cancel().catch(() => undefined); return }
      chunks.push(value)
    }
  } finally {
    signal?.removeEventListener("abort", abort)
    reader.releaseLock()
  }
}
