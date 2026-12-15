import { describe, expect, beforeEach, afterEach, spyOn, mock, test } from "bun:test"
import type { ProviderApiKey } from "../../contracts/domain"

const calls: Array<{ url: string; method: string; expected: string | undefined }> = []
let status = 200
import * as upstream from "./upstream"
beforeEach(() => { spyOn(upstream, "fetchCodexAccount").mockImplementation(async (_account, url, init = {}, _version, _before, expected) => {
  calls.push({ url: url.toString(), method: String(init.method), expected })
  return new Response(init.method === "GET" ? JSON.stringify({ selected: "breeze", voices: [{ voice: "breeze", name: "Breeze", accent: "US" }, { voice: "ember" }] }) : null, { status })
}) })
afterEach(() => { mock.restore() })
const { readVoiceSettings, writeVoiceSettings } = await import("./voice")
const account = { id: "credential", providerId: "codex", accountId: "account", credentialKind: "codex-oauth" } as ProviderApiKey

describe("Codex voice settings", () => {
  test("reads voice options with language and pins the account", async () => {
    calls.length = 0
    expect(await readVoiceSettings(account, "en-US")).toEqual({ voice: "breeze", voices: [{ id: "breeze", name: "Breeze", accent: "US" }, { id: "ember", name: "ember" }] })
    expect(calls[0]).toEqual({ url: "https://chatgpt.com/backend-api/settings/voices?voice_mode=wingman&spoken_language=en-US", method: "GET", expected: "account" })
  })
  test("writes an encoded selection and reports upstream failure", async () => {
    calls.length = 0
    await writeVoiceSettings(account, "a & b")
    expect(calls[0]).toEqual({ url: "https://chatgpt.com/backend-api/settings/account_user_setting?feature=voice_name&value=a+%26+b", method: "PATCH", expected: "account" })
    status = 403
    try { await expect(writeVoiceSettings(account, "breeze")).rejects.toThrow("403") } finally { status = 200 }
    await expect(writeVoiceSettings(account, " ")).rejects.toThrow("Choose a voice")
    await expect(readVoiceSettings({ ...account, accountId: undefined })).rejects.toThrow("identity")
  })
})
