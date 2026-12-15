import { describe, expect, test } from "bun:test"
import type { ProviderApiKey } from "../../contracts/domain"
import { createTranscriber } from "./transcription"

const account = { id: "credential", providerId: "codex", accountId: "account" } as ProviderApiKey
function formRequest(fields: Record<string, string | File> = {}) {
  const form = new FormData()
  form.set("model", "codex/codex-transcribe")
  form.set("file", new File(["audio"], "clip.mp3", { type: "audio/mpeg" }))
  for (const [key, value] of Object.entries(fields)) form.set(key, value)
  return new Request("https://gateway.test/v1/audio/transcriptions", { method: "POST", body: form })
}

describe("Codex transcription", () => {
  test.each([null, "id"])("accepts T3 dictation with repeated keywords and language %s", async language => {
    const form = new FormData()
    form.set("model", "codex/codex-transcribe")
    if (language) form.set("languages[]", language)
    form.append("keywords[]", "RawRoute")
    form.append("keywords[]", "Bun")
    form.set("file", new File(["audio"], "dictation.wav", { type: "audio/wav" }))
    const transcribe = createTranscriber(async (_account, _url, init) => {
      const body = init?.body as FormData
      expect([...body.keys()]).toEqual(language ? ["file", "language"] : ["file"])
      expect(body.get("language")).toBe(language)
      return Response.json({ text: "halo" })
    })
    const result = await transcribe(new Request("https://gateway.test/v1/audio/transcriptions", { method: "POST", body: form }), account)
    expect(result.status).toBe(200)
    expect(await result.json()).toEqual({ text: "halo" })
  })

  test("rejects ambiguous language hints and file-valued keywords", async () => {
    const transcribe = createTranscriber(async () => { throw new Error("unexpected dispatch") })
    for (const key of ["language", "languages[]"]) {
      const form = await formRequest({ "languages[]": "id" }).formData()
      form.append(key, "en")
      expect((await transcribe(new Request("https://gateway.test", { method: "POST", body: form }), account)).status).toBe(400)
    }
    expect((await transcribe(formRequest({ "keywords[]": new File(["x"], "x") }), account)).status).toBe(400)
  })

  test("forwards only supported fields to the fixed endpoint and returns text", async () => {
    const transcribe = createTranscriber(async (selected, url, init, _version, _before, expected) => {
      expect(selected).toBe(account)
      expect(url).toBe("https://chatgpt.com/backend-api/transcribe")
      expect(expected).toBe("account")
      expect(init?.redirect).toBe("error")
      const form = init?.body as FormData
      expect([...form.keys()].sort()).toEqual(["file", "language"])
      const file = form.get("file") as File
      expect([file.name, file.type, await file.text()]).toEqual(["audio.mp3", "audio/mpeg", "audio"])
      expect(form.get("language")).toBe("en")
      return Response.json({ text: "hello", extra: "ignored" })
    })
    const result = await transcribe(formRequest({ language: " en ", response_format: "text" }), account)
    expect(result.status).toBe(200)
    expect(result.headers.get("content-type")).toContain("text/plain")
    expect(await result.text()).toBe("hello")
  })

  test("rejects unsupported fields, models, formats and audio before dispatch", async () => {
    const transcribe = createTranscriber(async () => { throw new Error("unexpected dispatch") })
    for (const fields of [{ prompt: "hint" }, { model: "whisper-1" }, { response_format: "verbose_json" }, { file: new File(["a"], "a.flac", { type: "audio/flac" }) }] as Record<string, string | File>[]) {
      expect((await transcribe(formRequest(fields), account)).status).toBe(400)
    }
    const form = new FormData()
    form.append("model", "codex-transcribe")
    form.append("model", "codex-transcribe")
    expect((await transcribe(new Request("https://gateway.test", { method: "POST", body: form }), account)).status).toBe(400)
  })

  test("bounds streamed bodies and validates upstream responses", async () => {
    const oversized = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(26 * 1024 * 1024 + 1)); controller.close() } })
    const transcribe = createTranscriber(async () => new Response(JSON.stringify({ text: "x".repeat(65536) })))
    expect((await transcribe(new Request("https://gateway.test", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" }, body: oversized }), account)).status).toBe(413)
    expect((await transcribe(formRequest(), account)).status).toBe(502)
    const malformed = createTranscriber(async () => Response.json({ text: 1 }))
    expect((await malformed(formRequest(), account)).status).toBe(502)
    const json = createTranscriber(async () => Response.json({ text: "hi" }))
    expect(await (await json(formRequest({ model: "codex-transcribe" }), account)).json()).toEqual({ text: "hi" })
  })
})
