import { expect, test } from "bun:test"
import { parseRealtimeInput, readRealtimeInput } from "./realtime-input"

test("validates realtime multipart input", () => {
  const form = new FormData()
  form.set("sdp", "offer")
  form.set("session", JSON.stringify({ type: "realtime", model: "gpt-live-1.1-codex", output_modalities: ["audio"] }))
  expect(parseRealtimeInput(form)?.sdp).toBe("offer")
  form.set("session", "{")
  expect(parseRealtimeInput(form)).toBeUndefined()
  form.set("session", JSON.stringify({ type: "realtime", model: "wrong", output_modalities: ["audio"] }))
  expect(parseRealtimeInput(form)).toBeUndefined()
  form.set("session", JSON.stringify({ type: "realtime", model: "gpt-live-1.1-codex", output_modalities: ["text"] }))
  expect(parseRealtimeInput(form)).toBeUndefined()
  form.set("sdp", " ")
  expect(parseRealtimeInput(form)).toBeUndefined()
})

test("accepts a startup voice hint on Codex Live and accepts a text-only history and client delegation", () => {
  const form = new FormData()
  const session = { type: "realtime", model: "gpt-live-1.1-codex" }
  form.set("sdp", "offer")
  form.set("session", JSON.stringify({ ...session, audio: { output: { voice: "breeze" } } }))
  expect(parseRealtimeInput(form)?.session.audio).toEqual({ output: { voice: "breeze" } })
  form.set("session", JSON.stringify({ ...session, audio: { input: {}, output: { voice: "breeze" } } }))
  expect(parseRealtimeInput(form)).toBeUndefined()
  form.set("session", JSON.stringify({ ...session, delegation: { type: "client", ack_filler: false }, initial_items: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
  ] }))
  expect(parseRealtimeInput(form)?.session.delegation).toEqual({ type: "client", ack_filler: false })
  form.append("session", JSON.stringify(session))
  expect(parseRealtimeInput(form)).toBeUndefined()
})

test("reads OpenAI SDK multipart parts with empty filenames and a JSON charset", async () => {
  const session = { type: "realtime" as const, model: "gpt-realtime-2.1", audio: { output: { voice: "cedar" } } }
  const form = new FormData()
  form.set("sdp", new Blob(["offer"], { type: "application/sdp" }), "")
  form.set("session", new Blob([JSON.stringify(session)], { type: "application/json;charset=utf-8" }), "")
  expect(await readRealtimeInput(new Request("http://local/v1/realtime/calls", { method: "POST", body: form }))).toEqual({ sdp: "offer", session })
})
