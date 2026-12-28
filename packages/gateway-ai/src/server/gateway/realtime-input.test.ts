import { expect, test } from "bun:test"
import { liveDelegationTool, liveInputTranscriptionModel, liveModel } from "../../contracts/catalog"
import { parseRealtimeInput, readRealtimeInput, validRealtimeSession } from "./realtime-input"

const input = { transcription: { model: liveInputTranscriptionModel } }
const session = { type: "realtime" as const, model: liveModel, audio: { input }, tool_choice: "auto", tools: [liveDelegationTool] }

test("validates realtime multipart input", () => {
  const form = new FormData()
  form.set("sdp", "offer")
  form.set("session", JSON.stringify(session))
  expect(parseRealtimeInput(form)).toEqual({ sdp: "offer", session })
  form.set("session", "{")
  expect(parseRealtimeInput(form)).toBeUndefined()
  form.set("session", JSON.stringify(session))
  form.set("sdp", "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n")
  expect(parseRealtimeInput(form)).toBeUndefined()
  form.set("sdp", " ")
  expect(parseRealtimeInput(form)).toBeUndefined()
})

test("requires the Live delegation tool and validates optional OpenAI settings", () => {
  expect(validRealtimeSession({ type: "realtime", model: "codex/" + liveModel, tools: [liveDelegationTool] })).toBe(true)
  expect(validRealtimeSession({ ...session, audio: { output: { voice: "breeze" } } })).toBe(true)
  expect(validRealtimeSession({ ...session, initial_items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }] })).toBe(true)
  expect(validRealtimeSession({
    ...session, audio: { input, output: { voice: "breeze" } }, output_modalities: ["audio"],
    tools: [{
      ...liveDelegationTool, description: "Delegate work", parameters: {
        ...liveDelegationTool.parameters, properties: { task: { type: "string", description: "Work to do" } },
      },
    }],
  })).toBe(true)
  for (const overrides of [
    { model: "../invalid" }, { output_modalities: ["text"] }, { delegation: { type: "client" } }, { initial_items: [{ type: "message", role: "system", content: [] }] },
    { audio: { input: { transcription: { model: "other" } } } },
    { tool_choice: "none" }, { tools: [] }, { tools: [liveDelegationTool, liveDelegationTool] },
    { tools: [{ ...liveDelegationTool, name: "other" }] },
    { tools: [{ ...liveDelegationTool, parameters: { ...liveDelegationTool.parameters, additionalProperties: true } }] },
  ]) expect(validRealtimeSession({ ...session, ...overrides })).toBe(false)
})

test("standard realtime sessions pass through the OpenAI session shape by model ID", () => {
  expect(validRealtimeSession({
    type: "realtime", model: "gpt-realtime-9.9", instructions: "hi", turn_detection: { type: "server_vad" },
    temperature: 0.8, tools: [{ type: "mcp", server_label: "x" }],
  })).toBe(true)
  expect(validRealtimeSession({ type: "realtime", model: "codex/gpt-realtime-2.1-mini", output_modalities: ["text", "audio"] })).toBe(true)
  expect(validRealtimeSession({ type: "realtime", model: "gpt-4o-realtime-preview" })).toBe(true)
  expect(validRealtimeSession({ type: "realtime", model: "gpt-realtime", tools: "nope" })).toBe(false)
  expect(validRealtimeSession({ type: "realtime", model: "gpt-realtime", tools: ["nope"] })).toBe(false)
  expect(validRealtimeSession({ type: "realtime", model: "../invalid" })).toBe(false)
  expect(validRealtimeSession({ type: "realtime", model: "a".repeat(129) })).toBe(false)
})

test("reads raw SDP calls by ?model= without an issued session", async () => {
  const request = new Request("http://local/v1/realtime/calls?model=gpt-realtime-2.1-mini", { method: "POST", headers: { "content-type": "application/sdp" }, body: "offer" })
  expect(await readRealtimeInput(request)).toEqual({ sdp: "offer", session: { type: "realtime", model: "gpt-realtime-2.1-mini" } })
  const noModel = new Request("http://local/v1/realtime/calls", { method: "POST", headers: { "content-type": "application/sdp" }, body: "offer" })
  expect(await readRealtimeInput(noModel)).toBeUndefined()
})

test("reads OpenAI SDK multipart parts with empty filenames and a JSON charset", async () => {
  const session = { type: "realtime" as const, model: "gpt-realtime-2.1", audio: { output: { voice: "cedar" } } }
  const form = new FormData()
  form.set("sdp", new Blob(["offer"], { type: "application/sdp" }), "")
  form.set("session", new Blob([JSON.stringify(session)], { type: "application/json;charset=utf-8" }), "")
  expect(await readRealtimeInput(new Request("http://local/v1/realtime/calls", { method: "POST", body: form }))).toEqual({ sdp: "offer", session })
})
