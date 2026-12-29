import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { parsePairingInvitation } from "../../src/contracts/linked-servers"
import { LinkedServersSkeleton } from "../../src/web/components/linked-servers-view"

const fingerprint = "ab".repeat(32)
const encodedInvitation = btoa(JSON.stringify({ token: "private-invite-token", nodeId: "server-a", fingerprint }))
  .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")

test("pairing preview accepts only canonical HTTPS links and returns no invitation secret", () => {
  expect(parsePairingInvitation(`https://a.example/pair#${encodedInvitation}`)).toEqual({
    origin: "https://a.example",
    fingerprint,
  })
  expect(parsePairingInvitation(`https://a.example:8443/pair#${encodedInvitation}`)).toBeNull()
  expect(parsePairingInvitation(`https://a.example/other#${encodedInvitation}`)).toBeNull()
  expect(parsePairingInvitation(`https://user@a.example/pair#${encodedInvitation}`)).toBeNull()
  expect(parsePairingInvitation(`http://a.example/pair#${encodedInvitation}`)).toBeNull()
  expect(parsePairingInvitation(`https://a.example/pair?next=/#${encodedInvitation}`)).toBeNull()
  expect(parsePairingInvitation("https://a.example/pair#not-an-invitation")).toBeNull()
})

test("linked server loading layout shows controls without sample server data", () => {
  const markup = renderToStaticMarkup(<LinkedServersSkeleton />)
  expect(markup).toContain('data-variant="linked-servers"')
  expect(markup).toContain("Create pairing link")
  expect(markup).toContain("Link a server")
  expect(markup).not.toContain(fingerprint)
  expect(markup).not.toContain("server-a")
})
