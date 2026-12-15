import type { ProviderApiKey } from "../../contracts/domain"
import { boundedBody } from "../realtime-body"
import { fetchCodexAccount } from "./upstream"

export type CodexVoice = { id: string; name: string; description?: string; accent?: string; previewUrl?: string }
export type CodexVoiceSettings = { voice: string | null; voices: CodexVoice[] }

async function request(account: ProviderApiKey, path: string, query: Record<string, string>, method: "GET" | "PATCH") {
  if (account.credentialKind !== "codex-oauth" || !account.accountId) throw new Error("Codex account identity is unavailable.")
  const url = new URL(`https://chatgpt.com/backend-api/${path}`)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  const response = await fetchCodexAccount(account, url, { method, redirect: "error" }, undefined, undefined, account.accountId)
  if (!response.ok) throw new Error(`Codex voice settings request failed (${response.status}).`)
  return response
}

export async function readVoiceSettings(account: ProviderApiKey, language?: string): Promise<CodexVoiceSettings> {
  const response = await request(account, "settings/voices", { voice_mode: "wingman", ...(language ? { spoken_language: language } : {}) }, "GET")
  const data: unknown = JSON.parse((await boundedBody(response, 512_000))?.toString() ?? "null")
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid Codex voice settings response.")
  const settings = data as Record<string, unknown>
  if ((settings.selected != null && typeof settings.selected !== "string") || !Array.isArray(settings.voices)) throw new Error("Invalid Codex voice settings response.")
  const voices = settings.voices.map((item: unknown): CodexVoice => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid Codex voice settings response.")
    const option = item as Record<string, unknown>
    if (typeof option.voice !== "string" || !option.voice) throw new Error("Invalid Codex voice settings response.")
    return { id: option.voice, name: typeof option.name === "string" ? option.name : option.voice,
      ...(typeof option.description === "string" ? { description: option.description } : {}),
      ...(typeof option.accent === "string" ? { accent: option.accent } : {}),
      ...(typeof option.preview_url === "string" ? { previewUrl: option.preview_url } : {}) }
  })
  return { voice: typeof settings.selected === "string" ? settings.selected : null, voices }
}

export async function writeVoiceSettings(account: ProviderApiKey, voice: string): Promise<void> {
  if (!voice.trim()) throw new Error("Choose a voice.")
  const response = await request(account, "settings/account_user_setting", { feature: "voice_name", value: voice }, "PATCH")
  await response.body?.cancel()
}
