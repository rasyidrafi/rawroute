import { jsonError } from "@rawroute/observability/contracts/http"
import { listCodexAccounts } from "../../../../../../codex/oauth"
import { readVoiceSettings, writeVoiceSettings } from "../../../../../../codex/voice"

async function accountFor(accountId: string) {
  const { accounts } = await listCodexAccounts()
  return accounts.find(account => account.id === accountId && account.credentialKind === "codex-oauth")
}

export async function GET(request: Request, { accountId }: { accountId: string }) {
  const account = await accountFor(accountId)
  if (!account) return jsonError("Codex account not found.", 404)
  try {
    const language = new URL(request.url).searchParams.get("language") || undefined
    return Response.json(await readVoiceSettings(account, language), { headers: { "Cache-Control": "no-store" } })
  } catch {
    return jsonError("Unable to load voice settings.", 502)
  }
}

export async function PATCH(request: Request, { accountId }: { accountId: string }) {
  const body = await request.json().catch(() => null) as { voice?: unknown } | null
  if (typeof body?.voice !== "string" || !body.voice.trim() || body.voice.length > 256) return jsonError("Choose a voice.", 400)
  const account = await accountFor(accountId)
  if (!account) return jsonError("Codex account not found.", 404)
  try {
    await writeVoiceSettings(account, body.voice)
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } })
  } catch {
    return jsonError("Unable to save voice settings.", 502)
  }
}
