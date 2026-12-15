import { getBudgetRequestState, BudgetDeniedError, BudgetModelExcludedError, BudgetPricingUnavailableError } from "../analytics"
import { listProviderApiKeys, listProviders, listModels } from "../store"
import { readVoiceSettings } from "../codex/voice"
import { transcribe } from "../codex/transcription"
import { speak } from "../codex/speech"
import { observeRealtime, realtimeCandidates } from "../codex/realtime-access"
import { admitGatewayExecution, gatewayDrainSignal } from "./admission"
import { liveModel, liveProvider } from "../../contracts/catalog"

const failure = (message: string, status: number) => Response.json({ error: { message } }, { status })

export async function audioRequest(request: Request, path: string, keyId: string) {
  const voices = path === "/v1/audio/voices"
  const model = voices ? liveModel : path === "/v1/audio/transcriptions" ? "codex-transcribe" : path === "/v1/audio/speech" ? "codex-speech" : undefined
  if (!model) return failure("Unknown audio endpoint.", 404)
  if (request.method !== (voices ? "GET" : "POST")) return failure("Method not allowed.", 405)
  let release: (() => void) | undefined
  try {
    release = admitGatewayExecution()
    const live = liveProvider(await listProviders(), await listModels(), model)
    if (!live) return failure("Audio model unavailable.", 503)
    const accounts = realtimeCandidates(await listProviderApiKeys(live.provider.id), model)
    const account = accounts[0]
    if (!account) return failure("No eligible Codex account.", 503)
    const state = await getBudgetRequestState(keyId, "codex/" + model, live.configured?.id)
    if (state.admission) return failure("Audio requires an unrestricted budget.", 403)
    if (voices) {
      const language = new URL(request.url).searchParams.get("language") || undefined
      if (language && !/^[\w-]{1,40}$/.test(language)) return failure("Invalid language.", 400)
      const settings = await readVoiceSettings(account, language)
      return Response.json({ object: "list", data: settings.voices, model: "codex/" + liveModel, scope: "account", selection: "best_effort" }, { headers: { "cache-control": "no-store" } })
    }
    const signal = AbortSignal.any([request.signal, gatewayDrainSignal(), AbortSignal.timeout(60_000)])
    const input = new Request(request, { signal })
    const response = await (model === "codex-speech" ? speak : transcribe)(input, account)
    if (response.ok) observeRealtime(account, model, true)
    return response
  } catch (error) {
    if (error instanceof BudgetDeniedError || error instanceof BudgetModelExcludedError || error instanceof BudgetPricingUnavailableError) return failure(error.message, error.status)
    return failure("Audio service unavailable.", 503)
  } finally { release?.() }
}
