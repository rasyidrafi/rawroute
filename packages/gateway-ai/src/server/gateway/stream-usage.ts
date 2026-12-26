import { createSseDecoder, StreamUsage, type ServiceTierProfile } from "@zenmux/rosetta-ai/rawroute"

export { isTerminalStreamEvent } from "@zenmux/rosetta-ai/rawroute"

export async function collectStreamUsage(body: ReadableStream<Uint8Array>, profile: ServiceTierProfile = "openai", chatChoiceCount?: number) {
  const reader = body.getReader()
  const stream = new StreamUsage(profile, chatChoiceCount)
  let readFailed = false
  const decoder = createSseDecoder(event => stream.observe(event))
  let firstByteAt: number | undefined
  const readTimeoutMs = 300_000
  let deadline = Date.now() + readTimeoutMs
  const fail = () => {
    readFailed = true
    // Cancel resolves the pending read, but its own promise can wait for the
    // client branch of the tee. Never block accounting on that branch.
    void reader.cancel().catch(() => undefined)
  }
  // Move the deadline on activity instead of racing a new timer per SSE chunk.
  const checkIdle = () => {
    const remaining = deadline - Date.now()
    if (remaining > 0) timer = setTimeout(checkIdle, remaining)
    else fail()
  }
  let timer = setTimeout(checkIdle, readTimeoutMs)
  try {
    while (true) {
      // A continuously ready queue (including empty chunks) can starve timers.
      if (Date.now() >= deadline) {
        fail()
        break
      }
      const next = await reader.read()
      if (next.done) break
      if (!next.value.byteLength) continue
      const now = Date.now()
      deadline = now + readTimeoutMs
      firstByteAt ??= now
      decoder.write(next.value)
    }
  } catch {
    // Preserve any usage observed before an upstream disconnect/timeout. The
    // caller will settle the remaining amount conservatively when needed.
    fail()
  } finally {
    clearTimeout(timer)
  }
  decoder.finish()
  return { ...stream.result(readFailed), firstByteAt }
}
