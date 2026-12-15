import { getResetRadar } from "../../../../../codex/reset-radar"

export async function GET() {
  const radar = await getResetRadar()
  return Response.json(radar ?? { error: "Reset radar unavailable" }, { status: radar ? 200 : 503, headers: { "Cache-Control": "no-store" } })
}
