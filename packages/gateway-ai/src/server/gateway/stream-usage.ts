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
  const readWithTimeout = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const remaining = Math.max(0, deadline - Date.now())
    if (!remaining) throw new Error("Timed out while collecting streamed usage.")
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out while collecting streamed usage.")), remaining) }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  try {
    while (true) {
      const next = await readWithTimeout()
      if (next.done) {
        break
      }
      if (!next.value.byteLength) continue
      deadline = Date.now() + readTimeoutMs
      firstByteAt ??= Date.now()
      decoder.write(next.value)
    }
  } catch {
    // Preserve any usage observed before an upstream disconnect/timeout. The
    // caller will settle the remaining amount conservatively when needed.
    readFailed = true
    // A tee branch's cancellation waits for its sibling, which may still be
    // streaming to the client. Do not hold settlement open for that branch.
    void reader.cancel().catch(() => undefined)
  }
  decoder.finish()
  return { ...stream.result(readFailed), firstByteAt }
}
