import { expect, test } from "bun:test"
import { museToolNamespaces } from "./muse-tool-namespaces"

const namespaces = museToolNamespaces({
  model: "muse-ember-1-1",
  tools: [{ type: "namespace", name: "mcp__test", tools: [{ type: "function", name: "run" }] }],
})!
const encoder = new TextEncoder()

test("large fragmented tool arguments retain UTF-8, SSE metadata and split CRLF boundaries", async () => {
  const header = "id: 42\r\nevent: response.function_call_arguments.done\r\ndata: "
  const call = { name: "run", arguments: "🚀".repeat(65536) }
  const bytes = encoder.encode(header + JSON.stringify(call))
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 1023) controller.enqueue(bytes.subarray(i, i + 1023))
      for (const part of ["\r", "\n\r", "\n", ": unfinished"]) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
  const result = await new Response(namespaces.stream(source)).text()
  expect(result).toBe(header + JSON.stringify({ ...call, namespace: "mcp__test" }) + "\r\n\r\n: unfinished")
})

test("a chunk without newlines can resolve a pending bare CR separator before EOF", async () => {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(": ping\r\r"))
      controller.enqueue(encoder.encode("data: next"))
    },
  })
  const reader = namespaces.stream(source).getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(": ping\r\r")
  await reader.cancel()
})
