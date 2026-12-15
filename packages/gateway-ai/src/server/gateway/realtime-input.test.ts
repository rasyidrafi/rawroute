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
  expect(validRealtimeSession({
    ...session, audio: { input, output: { voice: "breeze" } }, output_modalities: ["audio"],
    tools: [{
      ...liveDelegationTool, description: "Delegate work", parameters: {
        ...liveDelegationTool.parameters, properties: { task: { type: "string", description: "Work to do" } },
      },
    }],
  })).toBe(true)
  for (const overrides of [
    { model: "wrong" }, { output_modalities: ["text"] }, { delegation: { type: "client" } }, { initial_items: [] },
    { audio: { input: { transcription: { model: "other" } } } },
    { tool_choice: "none" }, { tools: [] }, { tools: [liveDelegationTool, liveDelegationTool] },
    { tools: [{ ...liveDelegationTool, name: "other" }] },
    { tools: [{ ...liveDelegationTool, parameters: { ...liveDelegationTool.parameters, additionalProperties: true } }] },
  ]) expect(validRealtimeSession({ ...session, ...overrides })).toBe(false)
})

test("reads OpenAI SDK multipart parts with empty filenames and a JSON charset", async () => {
  const session = { type: "realtime" as const, model: "gpt-realtime-2.1", audio: { output: { voice: "cedar" } } }
  const form = new FormData()
  form.set("sdp", new Blob(["offer"], { type: "application/sdp" }), "")
  form.set("session", new Blob([JSON.stringify(session)], { type: "application/json;charset=utf-8" }), "")
  expect(await readRealtimeInput(new Request("http://local/v1/realtime/calls", { method: "POST", body: form }))).toEqual({ sdp: "offer", session })
})
