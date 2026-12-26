import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ComboModelPicker, groupComboModelOptions } from "../../src/web/components/combo-model-picker"
import { sharedModelLabel } from "../../src/web/shared-model-label"

test("shared labels shorten only the workspace UUID and retain the full picker ID", () => {
  const id = "b4d07234-d4a3-4582-b953-4277fcf70b1c/codex/gpt-6.3-astra"
  const option = { id, label: sharedModelLabel(id), detail: "Astra", shared: true }
  const html = renderToStaticMarkup(<ComboModelPicker value={id} options={[option]} onChange={() => {}} />)
  expect(html).toContain(">b4d07234…0b1c/codex/gpt-6.3-astra<")
  expect(html).toContain(`title="${id}"`)
  expect(sharedModelLabel(`default/${id}`)).toBe(`default/${id}`)
})

const options = [
  { id: "vendor/zeta", label: "vendor/zeta", detail: "Zeta", shared: false, provider: "Vendor" },
  { id: "own/alpha", label: "own/alpha", detail: "Alpha", shared: true, provider: "Vendor" },
  { id: "vendor/alpha", label: "vendor/alpha", detail: "Alpha", shared: false, provider: "Vendor" },
  { id: "no/provider", label: "no/provider", detail: "Orphan", shared: false, provider: " " },
]

test("combo picker groups targets by provider with names sorted and unattributed models last", () => {
  expect(groupComboModelOptions(options).map(group => [group.provider, group.models.map(option => option.id)])).toEqual([
    ["Vendor", ["own/alpha", "vendor/alpha", "vendor/zeta"]],
    ["Other models", ["no/provider"]],
  ])
  expect(groupComboModelOptions([])).toEqual([])
})

test("closed combo pickers skip unselected row details", () => {
  let reads = 0
  const other = { id: "other", label: "other", shared: false, get detail() { reads++; return "Other" } }
  renderToStaticMarkup(<ComboModelPicker value={null} options={[other]} onChange={() => {}} />)
  expect(reads).toBe(0)
})

test("combo picker trigger keeps duplicate display names distinguishable by gateway ID", () => {
  const duplicates = [
    { id: "vendor/one", label: "vendor/one", detail: "Twin", shared: false, provider: "Vendor" },
    { id: "vendor/two", label: "vendor/two", detail: "Twin", shared: false, provider: "Vendor" },
  ]
  const first = renderToStaticMarkup(<ComboModelPicker value="vendor/one" options={duplicates} onChange={() => {}} />)
  const second = renderToStaticMarkup(<ComboModelPicker value="vendor/two" options={duplicates} onChange={() => {}} />)
  expect(first).toContain("vendor/one")
  expect(first).not.toContain("vendor/two")
  expect(second).toContain("vendor/two")
  expect(second).not.toContain("vendor/one")
})

test("combo picker trigger leads with the model name and keeps the gateway ID secondary", () => {
  const selected = renderToStaticMarkup(<ComboModelPicker value="vendor/alpha" options={options} onChange={() => {}} />)
  expect(selected.indexOf("Alpha")).toBeLessThan(selected.indexOf("vendor/alpha"))
  expect(selected).toContain("font-mono")

  const shared = renderToStaticMarkup(<ComboModelPicker value="own/alpha" options={options} onChange={() => {}} />)
  expect(shared).toContain("Shared")

  const empty = renderToStaticMarkup(<ComboModelPicker value={null} options={options} onChange={() => {}} />)
  expect(empty).toContain("Select a local or shared model")
})
