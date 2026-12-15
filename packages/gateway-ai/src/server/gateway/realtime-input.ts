const encoder = new TextEncoder()
export function parseRealtimeInput(form: FormData): { sdp: string; session: Record<string, unknown>; instructions: string } | undefined {
  const sdp = form.get("sdp")
  const raw = form.get("session")
  if (typeof sdp !== "string" || !sdp.trim() || encoder.encode(sdp).length > 256_000 || typeof raw !== "string" || encoder.encode(raw).length > 32_000) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return undefined }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const session = parsed as Record<string, unknown>
  if ((session.model !== "gpt-live-1.1-codex" && session.model !== "codex/gpt-live-1.1-codex") || session.type !== "realtime" || (session.instructions !== undefined && typeof session.instructions !== "string") || !Array.isArray(session.output_modalities) || session.output_modalities.length !== 1 || session.output_modalities[0] !== "audio") return undefined
  return { sdp, session, instructions: (session.instructions as string | undefined) || "" }
}
