import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { RealtimeCallsTable, type RealtimeCall } from "../../packages/gateway-ai/src/web/components/realtime-view"

const call: RealtimeCall = { id: "call", apiKeyId: "key-id", apiKeyName: "App", accountName: "Account", startedAt: 1000, status: "active" }
const render = (calls: RealtimeCall[], pending: string | null = null) => renderToStaticMarkup(<RealtimeCallsTable calls={calls} now={61000} pending={pending} onStop={async () => true} />)

test("shows an empty state and active calls with a stop action", () => {
  expect(render([])).toContain("No realtime calls")
  const html = render([call])
  expect(html).toContain("Active")
  expect(html).toContain("App")
  expect(html).toContain("Account")
  expect(html).toContain("Force stop")
  expect(html).not.toContain('disabled=""')
})

test("disables stopping calls and offers a retry with an explanation after failure", () => {
  const stopping = render([{ ...call, status: "stopping" }])
  expect(stopping).toContain("Stopping")
  expect(stopping).toContain('disabled=""')
  const failed = render([{ ...call, status: "stop_failed" }])
  expect(failed).toContain("Stop failed")
  expect(failed).toContain("The call could not be stopped. Try again.")
  expect(failed).toContain("Retry stop")
  expect(failed).not.toContain('disabled=""')
  expect(render([{ ...call, status: "stop_failed" }], call.id)).toContain('disabled=""')
})
