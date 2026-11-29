import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { FormSubmitButton } from "../../../packages/ui/src/resource-feedback"

test("save submissions use the save icon while other actions keep their icon", () => {
  const save = renderToStaticMarkup(<FormSubmitButton save pending={false} idleLabel="Save changes" pendingLabel="Saving…" />)
  const add = renderToStaticMarkup(<FormSubmitButton pending={false} idleLabel="Add combo" pendingLabel="Adding…" />)
  const pending = renderToStaticMarkup(<FormSubmitButton save pending idleLabel="Save changes" pendingLabel="Saving…" />)
  expect(save).toContain("lucide-save")
  expect(add).toContain("lucide-check")
  expect(pending).not.toContain("lucide-save")
  expect(pending).toContain('aria-busy="true"')
})
