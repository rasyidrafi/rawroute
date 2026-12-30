import { expect, test } from "bun:test"
import { GatewayRetry } from "./retry"
import { RetryTraffic } from "./retry-traffic"

const createRetry = () => new GatewayRetry({ traffic: new RetryTraffic() })

test("model kind blocks sibling credentials but allows a distinct model", () => {
  const retry = createRetry()
  const first = retry.key("owner", "provider", "model", "first")
  const sibling = retry.key("owner", "provider", "model", "next")
  const otherModel = retry.key("owner", "provider", "other", "next")
  retry.dispatched(first)
  retry.failed(first, 400, new Headers(), "model")
  expect(retry.canDispatch(sibling)).toBe(false)
  expect(retry.canDispatch(otherModel)).toBe(true)
})

test("non-retryable invalid payload is terminal across owners and providers", () => {
  const retry = createRetry()
  const first = retry.key("owner", "provider", "model", "first")
  const other = retry.key("other", "other-provider", "other-model", "other-key")
  retry.dispatched(first)
  retry.failed(first, 400, new Headers(), "non-retryable")
  expect(retry.terminal).toBe(true)
  expect(retry.canDispatch(other)).toBe(false)
})

test("credential kind blocks aliases sharing a key but allows independent keys", () => {
  const retry = createRetry()
  const first = retry.key("owner", "provider", "model-a", "shared-key")
  const alias = retry.key("owner", "provider", "model-b", "shared-key")
  const independent = retry.key("owner", "provider", "model-a", "independent-key")
  retry.dispatched(first)
  retry.failed(first, 401, new Headers(), "credential")
  expect(retry.canDispatch(alias)).toBe(false)
  expect(retry.canDispatch(independent)).toBe(true)
})

test("x-should-retry false vetoes all fallback even when transient", () => {
  const retry = createRetry()
  const first = retry.key("owner", "provider", "model", "first")
  const fallback = retry.key("other", "other-provider", "model", "other-key")
  retry.dispatched(first)
  retry.failed(first, 503, new Headers({ "x-should-retry": "false", "retry-after": "1" }))
  expect(retry.terminal).toBe(true)
  expect(retry.canDispatch(fallback)).toBe(false)
})
