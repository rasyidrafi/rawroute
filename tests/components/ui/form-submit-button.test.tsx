import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { FormSubmitButton } from "../../../packages/ui/src/resource-feedback"

test("persisting form submissions use the save icon", () => {
  for (const label of ["Save changes", "Add combo", "Create key", "Update provider", "Change password", "Attach bucket"]) {
    const markup = renderToStaticMarkup(<FormSubmitButton pending={false} idleLabel={label} pendingLabel="Saving…" />)
    expect(markup).toContain("lucide-save")
    expect(markup).not.toContain("lucide-check")
  }
  const pending = renderToStaticMarkup(<FormSubmitButton pending idleLabel="Save changes" pendingLabel="Saving…" />)
  expect(pending).not.toContain("lucide-save")
  expect(pending).toContain('aria-busy="true"')
})
