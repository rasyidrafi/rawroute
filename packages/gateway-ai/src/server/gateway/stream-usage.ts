import { createSseDecoder, isTerminalStreamEvent, StreamUsage, type ServiceTierProfile } from "@zenmux/rosetta-ai/rawroute"

export { isTerminalStreamEvent } from "@zenmux/rosetta-ai/rawroute"

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function hasUsefulValue(value: unknown) {
  if (typeof value === "string") return value.trim().length > 0
  if (Array.isArray(value)) return value.length > 0
  const object = record(value)
  return object !== undefined && Object.keys(object).length > 0
}

function carriesMeaningfulData(payload: Record<string, unknown> | undefined) {
  if (!payload) return false
  if (Array.isArray(payload.choices) && payload.choices.length > 0) return true
  if (hasUsefulValue(payload.content) || hasUsefulValue(payload.text) || hasUsefulValue(payload.item) || hasUsefulValue(payload.content_block)) return true
  if (hasUsefulValue(payload.usage)) return true
  if (typeof payload.delta === "string" && hasUsefulValue(payload.delta)) return true
  const delta = record(payload.delta)
  const message = record(payload.message)
  if (delta && (hasUsefulValue(delta.content) || hasUsefulValue(delta.text) || hasUsefulValue(delta.thinking) || hasUsefulValue(delta.partial_json))) return true
  if (message && (hasUsefulValue(message.content) || hasUsefulValue(message.usage))) return true
  const response = record(payload.response)
  return Boolean(response && (
    (Array.isArray(response.output) && response.output.length > 0)
    || hasUsefulValue(response.output_item)
    || hasUsefulValue(response.usage)
  ))
}

function marksFailed(eventName: string, payload: Record<string, unknown> | undefined) {
  const event = eventName.trim().toLowerCase()
  const failedEvent = new Set(["error", "response.failed", "response.incomplete", "response.cancelled", "response.canceled"])
  if (failedEvent.has(event)) return true
  if (!payload) return false
  const response = record(payload.response)
  const type = typeof payload.type === "string" ? payload.type.trim().toLowerCase() : ""
  const failedStatus = new Set(["failed", "incomplete", "cancelled", "canceled"])
  const status = typeof payload.status === "string" ? payload.status.trim().toLowerCase() : ""
  const responseStatus = typeof response?.status === "string" ? response.status.trim().toLowerCase() : ""
  return failedEvent.has(event) || failedEvent.has(type) || failedStatus.has(status) || failedStatus.has(responseStatus)
    || (payload.error !== undefined && payload.error !== null)
    || (response?.error !== undefined && response.error !== null)
}

export async function collectStreamUsage(body: ReadableStream<Uint8Array>, profile: ServiceTierProfile = "openai", chatChoiceCount?: number) {
  const reader = body.getReader()
  const stream = new StreamUsage(profile, chatChoiceCount)
  let readFailed = false
  let sawFailed = false
  let sawMeaningful = false
  let sawTerminal = false
  const finishedChoices = new Set<number>()
  const decoder = createSseDecoder(event => {
    stream.observe(event)
    if (event.data.trim() === "[DONE]") {
      sawFailed ||= marksFailed(event.event, undefined)
      sawTerminal = true
      return
    }
    let payload: Record<string, unknown> | undefined
    try { payload = record(JSON.parse(event.data)) }
    catch { sawFailed = true; return }
    sawFailed ||= marksFailed(event.event, payload)
    sawMeaningful ||= carriesMeaningfulData(payload)
    sawTerminal ||= isTerminalStreamEvent(event.event, payload)
    if (chatChoiceCount !== undefined && Array.isArray(payload?.choices)) {
      payload.choices.forEach((choice, position) => {
        const value = record(choice)
        const index = value?.index === undefined ? position : value.index
        if (typeof value?.finish_reason === "string" && value.finish_reason.trim() !== ""
          && typeof index === "number" && Number.isInteger(index) && index >= 0 && index < chatChoiceCount) {
          finishedChoices.add(index)
        }
      })
    }
  })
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
  const vendor = stream.result(readFailed)
  const finishedChoicesAll = chatChoiceCount !== undefined && chatChoiceCount > 0 && finishedChoices.size === chatChoiceCount
  // The vendor completion tracker owns split-chunk-safe terminal detection;
  // the local tracker only adds failed/meaningful evidence on top of it.
  // finish_reason completion does not fabricate a terminal event: the public
  // flag stays vendor/tracker-based while completion also accepts all-finished.
  const terminalEventSeen = vendor.terminalEventSeen || sawTerminal
  return {
    ...vendor,
    completedNormally: Boolean(vendor.completedNormally && !sawFailed && (terminalEventSeen || finishedChoicesAll) && sawMeaningful),
    terminalEventSeen,
    firstByteAt,
  }
}
