import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import type { Model, Provider } from "../../src/contracts/domain"
import { GroupMembershipPicker } from "../../src/web/components/group-membership-picker"

test("group picker hides disabled candidates but allows removing existing members", () => {
  const providers = new Map(["on", "off"].map(id => [id, { id, name: id, enabled: id === "on" } as Provider]))
  const models = ["active", "disabled", "offline", "existing"].map(id => ({
    id, name: id, providerId: id === "offline" ? "off" : "on", enabled: id === "active" || id === "offline",
  } as Model))
  const html = renderToStaticMarkup(<GroupMembershipPicker models={models} selected={new Set(["existing"])} providers={providers} pending={false} onMove={() => {}} />)
  expect(html).toContain("Add active")
  expect(html).not.toContain("Add disabled")
  expect(html).not.toContain("Add offline")
  expect(html).toContain("Remove existing")
})
