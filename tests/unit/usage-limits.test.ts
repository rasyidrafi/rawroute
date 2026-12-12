import { expect, test } from "bun:test"
import { formatAccount } from "../../packages/gateway-ai/src/server/provider-account/format"

test("only key quotas contribute numeric amounts, including budgets reporting remaining spend", () => {
  const account = { windows: [{ label: "Key budget (monthly)", unit: "USD", remaining: 8, limit: 100 }] }
  expect(formatAccount(account, true).windows?.[0]).toMatchObject({
    amounts: { unit: "USD", used: 92, limit: 100 }, percent: 92, used: "92 USD",
  })
  expect(formatAccount(account).windows?.[0]?.percent).toBe(92)
  expect(formatAccount(account).windows?.[0]?.amounts).toBeUndefined()
})

test("derived percentages do not round up across the near-limit threshold", () => {
  const account = formatAccount({ windows: [{ label: "Weekly", used: 89.6, limit: 100 }] })
  expect(account.windows?.[0]?.percent).toBe(89.6)
})
