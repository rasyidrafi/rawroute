import { expect, test } from "bun:test"

test("verify aborts immediately and directs developers to scoped checks", async () => {
  const process = Bun.spawn(["bun", "--no-env-file", "scripts/verify.ts"], { stdout: "pipe", stderr: "pipe" })
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ])
  expect(exitCode).not.toBe(0)
  expect(stdout).toBe("")
  expect(stderr).toContain("Verification aborted")
  expect(stderr).toContain("scoped checks")
})
