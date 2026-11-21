import { jsonError } from "@rawroute/observability/contracts/http"
import { createModelRepricingJob, listPricingJobs, listProviderPricingJobs } from "../../../../../model-pricing"

// GET returns { jobs: PricingJob[] }; POST returns { job: PricingJob } (202).
// Progress is status, processedEvents and totalEvents; errors are in error.
export async function GET(request: Request) {
  const provider = new URL(request.url).searchParams.get("providerId")
  return Response.json({ jobs: provider === null ? await listPricingJobs() : await listProviderPricingJobs(provider) })
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null) as Record<string, unknown> | null
  try {
    if (!body || Array.isArray(body) || Object.keys(body).some(key => key !== "modelId" && key !== "versionId") || typeof body.modelId !== "string" || typeof body.versionId !== "string") throw new Error("Model and pricing version are required.")
    return Response.json({ job: await createModelRepricingJob(body.modelId, body.versionId) }, { status: 202 })
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Unable to start repricing.", 400)
  }
}
