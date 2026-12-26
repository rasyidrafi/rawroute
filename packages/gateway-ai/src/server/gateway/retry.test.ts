import { expect, test } from "bun:test"
import { GatewayRetry } from "./retry"

test("a model rejection blocks untried credentials only for that workspace, provider and model", () => {
  const retry = new GatewayRetry()
  const first = retry.key("owner", "provider", "model", "first")
  const next = retry.key("owner", "provider", "model", "next")
  expect(retry.canDispatch(next)).toBe(true)
  retry.dispatched(first)
  retry.failed(first, 400, new Headers(), "non-retryable")
  expect(retry.canDispatch(next)).toBe(false)
  expect(retry.canDispatch(retry.key("other", "provider", "model", "next"))).toBe(true)
  expect(retry.canDispatch(retry.key("owner", "other", "model", "next"))).toBe(true)
  expect(retry.canDispatch(retry.key("owner", "provider", "other", "next"))).toBe(true)
})
