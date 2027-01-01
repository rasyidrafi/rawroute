import { expect, jest, test } from "bun:test"
import { collectStreamUsage } from "./stream-usage"

const encoder = new TextEncoder()
const usage = encoder.encode('data: {"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\n')
const done = encoder.encode("data: [DONE]\n\n")

test("stream accounting extends the idle deadline only on nonempty chunks", async () => {
  jest.useFakeTimers()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const [accounting, client] = new ReadableStream<Uint8Array>({ start(c) { controller = c } }).tee()
  const reader = client.getReader()
  try {
    let settled = false
    const result = collectStreamUsage(accounting).finally(() => { settled = true })
    jest.advanceTimersByTime(200_000)
    const firstByteAt = Date.now()
    controller.enqueue(usage)
    await reader.read()
    jest.advanceTimersByTime(100_000)
    controller.enqueue(new Uint8Array())
    await reader.read()
    expect(settled).toBe(false)
    jest.advanceTimersByTime(200_000)
    expect(await result).toMatchObject({ firstByteAt, usage: { input: 12, output: 3 }, completedNormally: false })
    // Timeout settles usage without closing or waiting for the client.
    controller.enqueue(done)
    expect((await reader.read()).value).toEqual(done)
  } finally {
    controller.close()
    jest.useRealTimers()
  }
})

test("stream accounting handles a terminal event split across chunks", async () => {
  const result = await collectStreamUsage(new ReadableStream({ start(c) {
    c.enqueue(usage)
    c.enqueue(done.subarray(0, 8))
    c.enqueue(done.subarray(8))
    c.close()
  } }))
  expect(result).toMatchObject({ completedNormally: true, terminalEventSeen: true, usage: { input: 12, output: 3 } })
})

test("a malformed data frame prevents normal completion", async () => {
  const result = await collectStreamUsage(new ReadableStream({ start(c) {
    c.enqueue(encoder.encode('data: {"choices":[{"message":{"content":"hello"}}]}\n\n'))
    c.enqueue(encoder.encode("data: {malformed json}\n\n"))
    c.enqueue(done)
    c.close()
  } }))

  expect(result).toMatchObject({ completedNormally: false, terminalEventSeen: true })
})

test("a nonempty string delta counts as meaningful stream output", async () => {
  const result = await collectStreamUsage(new ReadableStream({ start(c) {
    c.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"hello"}\n\n'))
    c.enqueue(encoder.encode('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n'))
    c.close()
  } }))

  expect(result).toMatchObject({ completedNormally: true, terminalEventSeen: true })
})

test("an empty object delta does not count as meaningful stream output", async () => {
  const result = await collectStreamUsage(new ReadableStream({ start(c) {
    c.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":""}}\n\n'))
    c.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'))
    c.close()
  } }), "anthropic")

  expect(result).toMatchObject({ completedNormally: false, terminalEventSeen: true })
})
