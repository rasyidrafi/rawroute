import { liveTranscriptionModel } from "../../contracts/catalog"
import { safeDepth } from "./realtime-input"

type Frame = Record<string, unknown>
const object = (value: unknown): value is Frame => Boolean(value && typeof value === "object" && !Array.isArray(value))

function transcriptionSettings(session: Frame) {
  const audio = session.audio
  if (!object(audio) || !object(audio.input) || !object(audio.input.transcription)) return
  return audio.input.transcription
}

export function validTranscriptionSession(session: unknown): session is Frame {
  if (!object(session) || session.type !== "transcription") return false
  if (!safeDepth(session) || Buffer.byteLength(JSON.stringify(session)) > 32_000) return false
  if (!Object.keys(session).every(key => key === "type" || key === "audio" || key === "include")) return false
  const model = transcriptionSettings(session)?.model
  return model === liveTranscriptionModel || model === "codex/" + liveTranscriptionModel
}

// Keep the model spelling the client selected when acknowledging a session update.
export function createTranscriptionRelay() {
  let requestedModel: string = liveTranscriptionModel
  return {
    fromClient(frame: Frame) {
      if (frame.type === "session.update") {
        if (!validTranscriptionSession(frame.session)) throw new Error("Invalid transcription session.")
        const settings = transcriptionSettings(frame.session)!
        requestedModel = String(settings.model)
        settings.model = liveTranscriptionModel
      } else if (frame.type !== "input_audio_buffer.append" && frame.type !== "input_audio_buffer.commit" && frame.type !== "input_audio_buffer.clear") {
        throw new Error("Unsupported transcription event.")
      }
      return { upstream: [frame], downstream: [] }
    },
    fromProvider(frame: Frame) {
      if (frame.type === "session.updated" && object(frame.session)) {
        const settings = transcriptionSettings(frame.session)
        if (settings?.model === liveTranscriptionModel) settings.model = requestedModel
      }
      return [frame]
    },
  }
}
