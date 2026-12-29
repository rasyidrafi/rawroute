import { randomBytes } from "node:crypto"

const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Link a server</title>
</head>
<body>
  <main>
    <h1>Link a server</h1>
    <p>This invitation link is meant to be pasted into Settings → Linked Servers on the second server.</p>
    <p>If you opened it here, the invitation has not been used. Return to the second server and paste the original link there.</p>
  </main>
  <script nonce="__NONCE__">history.replaceState(null, '', '/pair')</script>
</body>
</html>`

export function GET() {
  const nonce = randomBytes(18).toString("base64")
  return new Response(page.replace("__NONCE__", nonce), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  })
}
