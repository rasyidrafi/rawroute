import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router"
import { DashboardApiProvider } from "@rawroute/platform/web"
import { CanonicalModelPicker } from "../../packages/gateway-ai/src/web/components/canonical-model-picker"
import { PricingEditor } from "../../packages/gateway-ai/src/web/components/model-editor-pricing"
import { RateInputs } from "../../packages/gateway-ai/src/web/components/model-rate-inputs"
import type { CanonicalModelSummary, PricingRates } from "../../packages/gateway-ai/src/contracts/domain"

const rates: PricingRates = { inputMicrosPerMillion: 5_000_000, outputMicrosPerMillion: 30_000_000, cacheReadMicrosPerMillion: 500_000, cacheCreationMicrosPerMillion: 0 }
const catalogModel: CanonicalModelSummary = {
  id: "openai/gpt-5.5", name: "GPT-5.5", provider: "openai", family: "gpt",
  pricing: rates, contextTiers: [], contextLimit: 1_050_000, source: "models.dev",
  pricingInput: { pricing: rates, contextTiers: [], serviceTiers: [] },
}

test("fixed canonical picker renders a non-interactive fixed link", () => {
  const markup = renderToStaticMarkup(<MemoryRouter><DashboardApiProvider workspaceId="default"><CanonicalModelPicker fixed canonicalModel={catalogModel} canonicalModelId="openai/gpt-5.5" linkedName="GPT-5.5" setCanonicalModel={() => {}} /></DashboardApiProvider></MemoryRouter>)
  expect(markup).toContain("openai/gpt-5.5")
  expect(markup).toContain("Fixed link")
  expect(markup).not.toContain("Clear canonical link")
  expect(markup).not.toContain("Select pricing reference model")
})

test("editable canonical picker still offers selection", () => {
  const markup = renderToStaticMarkup(<MemoryRouter><DashboardApiProvider workspaceId="default"><CanonicalModelPicker canonicalModel={null} canonicalModelId="" setCanonicalModel={() => {}} /></DashboardApiProvider></MemoryRouter>)
  expect(markup).toContain("Select pricing reference model")
})

test("read-only rate inputs are disabled", () => {
  const markup = renderToStaticMarkup(<RateInputs rates={rates} prefix="Standard" onChange={() => {}} readOnly />)
  expect(markup.match(/<input[^>]*\sdisabled(?:\s|>|=)/g)!.length).toBe(4)
  const editable = renderToStaticMarkup(<RateInputs rates={rates} prefix="Standard" onChange={() => {}} />)
  expect(editable.match(/<input[^>]*\sdisabled(?:\s|>|=)/g) ?? []).toHaveLength(0)
})

test("read-only pricing editor shows catalog rates without edit controls", () => {
  const markup = renderToStaticMarkup(<PricingEditor effective="openai-responses" draft={{ rates, contextTiers: [], serviceTiers: [] }} onChange={() => {}} catalog={catalogModel} reference="models.dev · openai/gpt-5.5" loading={false} readOnly />)
  expect(markup).toContain("Rates follow the linked catalog")
  expect(markup).not.toContain("Add service tier")
  expect(markup).not.toContain("Review catalog rates")
})
