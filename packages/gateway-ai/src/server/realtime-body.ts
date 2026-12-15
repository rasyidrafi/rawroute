export async function boundedBody(request: Request | Response, limit: number) {
  const reader = request.body?.getReader()
  if (!reader) return
  let length = 0
  const chunks: Uint8Array[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks)
    length += value.byteLength
    if (length > limit) { await reader.cancel().catch(() => undefined); return }
    chunks.push(value)
  }
}
