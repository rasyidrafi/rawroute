import { expect, test } from "bun:test"
import { parseRealtimeInput } from "./realtime-input"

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
