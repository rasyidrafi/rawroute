import { expect, mock, test } from "bun:test"

const account = { id: "one", credentialKind: "codex-oauth" }
const read = mock(async () => ({ voice: "breeze", voices: [] }))
const write = mock(async () => {})
mock.module("../../../../../../codex/oauth", () => ({ listCodexAccounts: async () => ({ accounts: [account] }) }))
mock.module("../../../../../../codex/voice", () => ({ readVoiceSettings: read, writeVoiceSettings: write }))
const { GET, PATCH } = await import("./index")

test("reads and writes only the requested workspace account", async () => {
  const response = await GET(new Request("http://localhost/voice?language=fr"), { accountId: "one" })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ voice: "breeze", voices: [] })
  expect(read).toHaveBeenCalledWith(account, "fr")
  const saved = await PATCH(new Request("http://localhost/voice", { method: "PATCH", body: JSON.stringify({ voice: "ember" }) }), { accountId: "one" })
  expect(saved.status).toBe(200)
  expect(write).toHaveBeenCalledWith(account, "ember")
  expect((await GET(new Request("http://localhost/voice"), { accountId: "other" })).status).toBe(404)
  expect((await PATCH(new Request("http://localhost/voice", { method: "PATCH", body: "{}" }), { accountId: "one" })).status).toBe(400)
})
