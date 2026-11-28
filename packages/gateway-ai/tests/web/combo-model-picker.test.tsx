import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ComboModelPicker, groupComboModelOptions } from "../../src/web/components/combo-model-picker"

const options = [
  { id: "vendor/zeta", label: "vendor/zeta", detail: "Zeta", shared: false },
  { id: "own/alpha", label: "own/alpha", detail: "Alpha", shared: true },
  { id: "vendor/alpha", label: "vendor/alpha", detail: "Alpha", shared: false },
]

test("combo picker groups local and shared targets with names sorted inside each group", () => {
  expect(groupComboModelOptions(options).map(group => [group.label, group.models.map(option => option.id)])).toEqual([
    ["Local models", ["vendor/alpha", "vendor/zeta"]],
    ["Shared models", ["own/alpha"]],
  ])
  expect(groupComboModelOptions([])).toEqual([])
})

test("combo picker trigger keeps duplicate display names distinguishable by gateway ID", () => {
  const duplicates = [
    { id: "vendor/one", label: "vendor/one", detail: "Twin", shared: false },
    { id: "vendor/two", label: "vendor/two", detail: "Twin", shared: false },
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
