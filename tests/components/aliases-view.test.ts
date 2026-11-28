import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

test("combos expose copyable gateway IDs and shared models", () => {
  const view = readFileSync(new URL("../../packages/gateway-ai/src/web/components/aliases-view.tsx", import.meta.url), "utf8")

  const layout = readFileSync(new URL("../../packages/gateway-ai/src/web/components/routing-table-layout.tsx", import.meta.url), "utf8")
  const copyControl = readFileSync(new URL("../../packages/gateway-ai/src/web/components/copyable-gateway-id.tsx", import.meta.url), "utf8")
  expect(layout).toContain('id: "gateway", label: "Gateway ID"')
  expect(view).toContain('<CopyableGatewayId id={combo.combo}')
  expect(copyControl).toContain('copy(id, "Gateway ID copied")')
  expect(view).toContain('variant="outline"')
  expect(view).toContain('id: "Status", label: "Status"')
  expect(view).toContain("Shared Models")
  expect(view).toContain("setEditingCombo(combo)")
})

test("combo form pairs gateway ID and name with ordered local and shared models", () => {
  const form = readFileSync(new URL("../../packages/gateway-ai/src/web/components/combo-form.tsx", import.meta.url), "utf8")
  const picker = readFileSync(new URL("../../packages/gateway-ai/src/web/components/combo-model-picker.tsx", import.meta.url), "utf8")

  expect(form).toContain('label="Gateway ID"')
  expect(form).toContain('label="Name"')
  expect(form).toContain('label="Models / fallback order"')
  expect(form).toContain("<ComboModelPicker")
  expect(form).toContain("disabled={!selectedModel || members.length >= 8}")
  expect(form).toContain('sharedModels.filter((model) => model.status === "active" || model.status === "paused")')
  expect(form).toContain("Waiting for Unlimited Mode")
  expect(form).toContain("shared: false")
  expect(form).toContain("shared: true")
  expect(form).toContain("provider: model.providerName || null")
  expect(form).toContain("provider: model.providerName || null, shared: true")
  expect(picker).toContain("Select a local or shared model")
  expect(picker).toContain('{selected?.shared && <Badge variant="secondary">Shared</Badge>}')
  expect(picker).toContain('{option.shared && <Badge variant="secondary">Shared</Badge>}')
  expect(picker).toContain("Groups combo targets by provider")
  expect(form).toContain("onDragEnd={reorderMembers}")
})
