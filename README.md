# RawRoute

RawRoute is a self-hosted AI gateway and dashboard with workspaces, gateway keys,
budgets, model routing and usage analytics. It connects directly to configured AI
providers, with optional Executor tools and an S3 Storage Gateway. One Bun process
and SQLite database serve the application.

## Run

With Docker and Docker Compose installed:

```sh
docker compose up -d
```

Open `http://localhost:8080`. The initial administrator password is
`123456`, displayed on the login page until the required first password change.
Internal secrets and the initial AI gateway key are generated and persisted
automatically. Saved passwords and keys survive restarts. No environment file or
secret entry is needed. Set trusted origins only if your reverse proxy needs them.
Configure provider origins and credentials from the dashboard.

Older external Compose installs used the `rawroute-data` volume; the current
`docker-compose.yml` uses `rawroute-managed-data`. Do not switch Compose files
directly or the new app will start with an empty database. Before updating the old
checkout, save its exact `docker-compose.external.yml` as
`docker-compose.external.rollback.yml` beside the original `cliproxy/` directory.
Keep that file there so its relative config/auth/log/plugin paths still resolve.
Save the old environment file privately. Stop the old app, engine, and every SQLite
writer before previewing:

```sh
PROJECT="your-old-compose-project"
OLD_PROJECT_DIR="/absolute/path/to/original/compose-project" # contains cliproxy/
OLD_COMPOSE="$OLD_PROJECT_DIR/docker-compose.external.rollback.yml"
OLD_ENV="/private/path/to/saved-old.env"
CATALOG="/absolute/private/path/models-dev-v2.json" # genuine priced models.dev v2 snapshot
NEW_IMAGE="docker.io/rasyidrafi/rawroute:latest" # use the selected upgrade image
docker compose --project-directory "$OLD_PROJECT_DIR" -p "$PROJECT" --env-file "$OLD_ENV" -f "$OLD_COMPOSE" stop rawroute cli-proxy-api
OLD_CONTAINER="$(docker compose --project-directory "$OLD_PROJECT_DIR" -p "$PROJECT" --env-file "$OLD_ENV" -f "$OLD_COMPOSE" ps -a -q rawroute)"
OLD_ENGINE="$(docker compose --project-directory "$OLD_PROJECT_DIR" -p "$PROJECT" --env-file "$OLD_ENV" -f "$OLD_COMPOSE" ps -a -q cli-proxy-api)"
docker pull "$NEW_IMAGE"
NEW_TIMEZONE="$(docker compose -p "$PROJECT" --env-file "$OLD_ENV" -f docker-compose.yml config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["services"]["rawroute"]["environment"]["TIMEZONE"])')"
python3 scripts/deployment/migrate_external_volume.py --container "$OLD_CONTAINER" --engine-container "$OLD_ENGINE" --new-image "$NEW_IMAGE" --catalog "$CATALOG" --timezone "$NEW_TIMEZONE"
python3 scripts/deployment/migrate_external_volume.py --container "$OLD_CONTAINER" --engine-container "$OLD_ENGINE" --new-image "$NEW_IMAGE" --catalog "$CATALOG" --timezone "$NEW_TIMEZONE" --apply --writers-stopped
```

The preview reads the stopped database and credential mapping without writing to the
old volume or auth/config files. Apply copies the database, converts usage, credentials, request logs and pricing,
and starts an isolated candidate to verify deep health against the new volume.
Use a genuine offline priced models.dev v2 snapshot, never a fixture, for the catalog.
Keep the same Compose environment and timezone for preview, apply and startup. It reads the actual auth/config bind
sources from the stopped old engine container and mounts both read-only. For the old
v8 `oauth.auth-dir: ~/.cli-proxy-api` config, the helper runs as root with
`HOME=/root` and mounts auth at `/root/.cli-proxy-api`; it does not resolve `~` using
the app image's `bun` user. Unsupported config layouts or path mismatches fail closed.
Even with no Codex accounts, the importer writes and verifies the required schema
marker. Apply keeps the old volume unchanged and tags its exact image for rollback.
It also pins the selected new image under the printed `newImageTag`, so Compose
starts the same image that performed the conversion rather than a moved `latest` tag.
Keep the old Compose file, environment, auth/config sources, volume and image until
the new deployment is verified. Start the new app only after migration reports success:

```sh
UPGRADE_IMAGE="rawroute:external-upgrade-0123456789ab" # replace with newImageTag from the apply output
RAWROUTE_IMAGE="$UPGRADE_IMAGE" docker compose -p "$PROJECT" --env-file "$OLD_ENV" -f docker-compose.yml up -d
```

If migration fails, do not start the new app. The old volume and auth/config sources
remain intact; after confirming no container uses the printed destination volume,
remove only that destination after resolving the reported cause, then retry:

```sh
DESTINATION="${PROJECT}_rawroute-managed-data"
test -z "$(docker ps -q --filter "volume=$DESTINATION")" && docker volume rm "$DESTINATION"
```

Add `-f docker-compose.storage.yml` to the new Compose command if Storage was enabled.
To roll back, stop the new deployment without
deleting volumes, then start the saved old Compose file from its original project
directory so relative auth/config/log/plugin mounts resolve as before:

```sh
docker compose -p "$PROJECT" -f docker-compose.yml down
ROLLBACK_IMAGE="rawroute:external-rollback-0123456789ab" # replace with rollbackImage from the migration output
RAWROUTE_IMAGE="$ROLLBACK_IMAGE" docker compose --project-directory "$OLD_PROJECT_DIR" -p "$PROJECT" --env-file "$OLD_ENV" -f "$OLD_COMPOSE" up -d rawroute cli-proxy-api
```

AI-only is the default. Enable Storage with one optional overlay:

```sh
docker compose -f docker-compose.yml -f docker-compose.storage.yml up -d
```

Then add an S3 connection, attach a bucket and issue a client key in **Storage
Gateway**. Storage prepares its schema and persistent encryption key automatically;
no manual migration or key generation is needed. Native runs opt in with
`STORAGE_ENABLED=true`. The overlay exposes S3 on loopback port 9000; use a TLS
proxy for remote access. Preserve the SQLite file and adjacent `.storage-key`
together in backups.

Executor is optional: configure `EXECUTOR_UPSTREAM_API_KEY` in `.env.local` and
start Compose with `--profile executor`. Its service stays private.

Run one process per database and persist `/data` in containers. Stop the writer
before taking a complete backup, including SQLite WAL files. Existing legacy usage
data requires offline conversion before upgrading;
inspect `scripts/migrations/usage-projection.ts` and its stopped-writer checks
before deployment.
Existing installations also need `scripts/migrations/request-log-groups.ts --sqlite <file>
--apply --writers-stopped` run with Bun before upgrading request logs; it creates a backup
and the workspace-scoped grouping index without inventing historical fallback links.
Rerun it when upgrading from the old request-chain index, using a fresh explicit
`--backup <new-file>`. Routing names/IDs are captured on new requests; historical
records are preserved without guessing missing snapshots.
Automatic service-tier detection requires `scripts/migrations/service-tier-pricing.ts
--sqlite <file> --catalog <models.dev-v2.json> --apply --writers-stopped --backup <new-file>`.
The v3 upgrade removes obsolete per-model tier settings while preserving pricing and
historical usage. Tiers are detected automatically using the upstream protocol. Every
model can use catalog, custom, or Standard-multiplier rates in Model Pricing; catalog
imports preserve custom tier prices. Reported tiers override requested tiers.
After service-tier pricing, stop all writers and preview `bun scripts/migrations/model-owned-pricing.ts
--sqlite <file>`. Resolve any reported errors before applying with `--apply --writers-stopped
--backup <new-file>`; apply creates and verifies a backup. Repeat preview to confirm a no-op.
In the production image (working directory `/app/dist`), use `bun migrations/model-owned-pricing.js --sqlite <file>`
for preview. With all writers still stopped, append `--apply --writers-stopped --backup <new-file>`
to apply; choose a new backup path on persistent storage, then rerun the preview command.
After model-owned pricing, preview `bun scripts/migrations/model-reasoning-capability.ts --sqlite <file>`
with writers stopped. Apply with `--apply --writers-stopped --backup <new-file>`, then
repeat preview to confirm a no-op. In the production image use
`bun migrations/model-reasoning-capability.js --sqlite <file>` with the same flags.
This removes obsolete model reasoning capability fields without changing request defaults.
Existing model shares require `bun scripts/migrations/model-share-conditions.ts
--sqlite <file> --apply --writers-stopped --backup <new-file>` before upgrading to
conditional sharing. Existing grants remain unconditional.

## Develop and verify

Use Bun 1.4.2 and initialize the pinned Rosetta fork before installing dependencies.
The gateway and Docker build consume its local TypeScript package directly.

```sh
git submodule update --init --recursive
bun install --frozen-lockfile
bun run dev
```

Development serves `http://localhost:3000` and persists data in `data/`.
Source lives in `apps/console/` and owner packages under `packages/`.
Read source and tests for behavior; follow `AGENTS.md` for coding rules.

Use scoped checks during development: lint, separate typechecking and relevant
tests for source changes; build and focused browser tests for affected browser
flows. Prose-only edits need no runtime suites. See `AGENTS.md` for acceptance rules.

`bun run verify` intentionally aborts; use scoped checks locally. CI runs the full
checks on pull requests and main code pushes; only main builds publish images.
Build/start independently with `bun run build` and `bun run start`.

Third-party attributions are in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).

## Realtime for external apps

Connect a Codex OAuth account in the workspace. Authenticate your backend with
`Authorization: Bearer <workspace key>`. Voice and call usage is not yet settled
in the budget ledger, so pricing and spend caps do not block these requests.
`GET /v1/realtime/capabilities` lists configured routes and event transports.
Provider entitlement is checked on use.

| Model (optional `codex/` prefix) | Transport | Events |
| --- | --- | --- |
| `gpt-realtime`, `gpt-realtime-mini`, `gpt-realtime-1.5`, `gpt-realtime-2`, `gpt-realtime-2.1`, `gpt-realtime-2.1-mini` | WebSocket or WebRTC | OpenAI Realtime GA. Use the browser’s `oai-events` data channel for WebRTC events, or a direct WebSocket for audio and events. Set `audio.output.voice` before audio output starts. |
| `gpt-live-1.1-codex` | WebRTC and a WebSocket sideband | OpenAI Realtime transcript and function events. Register exactly one `delegate_task` tool. The provider controls turns and voice. |
| `skydive` (experimental) | WebRTC with H.264 video | Ordered negotiated data channel 0. Rosetta converts text, drawings and commands into application events or `computer_action` function calls. |

For server-side OpenAI SDK clients, point the client at your HTTPS gateway.
The standard socket supports native Realtime audio, transcription and tool events
subject to the selected model. This example uses the Node SDK and its `ws` peer.

```js
import OpenAI from "openai"
import { OpenAIRealtimeWS } from "openai/realtime/ws"

const api = new OpenAI({ baseURL: "https://gateway.example/v1", apiKey: process.env.RAWROUTE_KEY })
const rt = new OpenAIRealtimeWS({ model: "gpt-realtime-2.1" }, api)
rt.on("error", error => console.error(error.message))
rt.on("session.created", () => rt.send({
  type: "session.update",
  session: { type: "realtime", audio: { output: { voice: "cedar" } } },
}))
// After session.updated send audio or conversation items. Call rt.close() when done.
```

For a browser, your authenticated backend should issue one short-lived secret per
call with `POST /v1/realtime/client_secrets`. Example JSON body:

```json
{"session":{"type":"realtime","model":"gpt-realtime-2.1","audio":{"output":{"voice":"cedar"}}},"expires_after":{"anchor":"created_at","seconds":60}}
```

Return only the resulting `value`, `expires_at` and `session` to that client.
Never put the workspace key or Codex credentials in frontend code. The temporary
secret authorizes one session start, defaults to 60 seconds and lasts at most
600 seconds. Codex Live and Skydive require their control socket before expiry.
The [Rosetta browser helper](vendor/rosetta-ai/README.md#realtime) handles their
WebRTC flow.

- **Direct socket** — Open `wss://gateway.example/v1/realtime?model=gpt-realtime-2.1`.
  Servers use bearer auth. Browsers offer subprotocols `["realtime", "openai-insecure-api-key." + value]`.
- **WebRTC** — Send a bearer-authenticated multipart `POST /v1/realtime/calls`
  containing the SDP offer in `sdp` and the JSON configuration in `session`.
  A temporary secret also supports a raw `application/sdp` offer using the issued
  configuration. The 201 answer is SDP. For standard Realtime, create the
  `oai-events` data channel before the offer and use it for events and tool calls;
  a server sideband is not available for the Codex OAuth calls tested. For Codex
  Live, send an audio-only offer and open
  `wss://gateway.example/v1/realtime?call_id=<id>` using the last segment of
  `Location` and the same credential within 60 seconds. Keep that socket open
  throughout the call.
- **Stop** — Close the peer and any control socket, then request
  `POST /v1/realtime/calls/{id}/hangup` with the same credential while valid.
  A 202 accepts the request. After secret expiry the HTTP route returns 401.
  Browsers can still stop the call by closing the socket and peer. Skydive has no verified remote hangup API. Clients must close
  the peer on socket closure and explicitly stop their own capture tracks.

For Codex Live, send this session at call creation. Descriptions are optional.

```json
{"type":"realtime","model":"gpt-live-1.1-codex","tool_choice":"auto","tools":[{"type":"function","name":"delegate_task","parameters":{"type":"object","properties":{"task":{"type":"string"}},"required":["task"],"additionalProperties":false}}]}
```

Read completed function calls from a completed `response.done`. Parse the JSON arguments
and dispatch each `call_id` once. Return a `conversation.item.create` event with a
`function_call_output` item using the same `call_id` and a string `output`, followed by
`response.create`. The provider controls speech. To close a superseded call silently,
use the exact output string `{"status":"superseded"}`. The Codex Live guide in the
dashboard includes working server and browser examples.

Each enabled OAuth identity can hold one reservation in this gateway process.
RawRoute rotates idle accounts in the key's workspace and returns 409 when busy.
Admins can inspect calls, force stop or retry failed hangups in **Gateway → Realtime**.
Failed remote hangups keep the account reserved. Separate processes and calls
outside this gateway do not share its in-memory reservations.

### Calling from another application

The Codex provider page shows copyable built-in model IDs and eligibility.
Discovery never removes built-ins. An unverified model has no recent decisive
account result. A successful signaling request cannot guarantee that media or
a later tool action will work. Before a call exists, Live and Skydive can try
another free account on HTTP 403, 404 or 429. An established call stays on
one account. The [calling example](vendor/rosetta-ai/README.md#switching-calls)
uses this repository's Rosetta fork.

Use the same unrestricted workspace key on your backend for these routes.

| Request | Payload and result |
| --- | --- |
| GET /v1/audio/voices?language=en-US | Returns data with voice IDs and names from an eligible account. The catalog request does not reserve that account. |
| POST /v1/audio/transcriptions | Multipart file, model=codex-transcribe, optional language and response_format=json or text. |
| POST /v1/audio/speech | JSON {"model":"codex-speech","input":"Hello","language":"en","voice":"default"}. Returns MP3 pronunciation audio. |

For Live, open the Codex provider's account list and choose **Voice**.
Saving changes the ChatGPT account preference for future calls, including
other clients sharing the account. Set each eligible account individually.
The workspace admin routes GET and PATCH /api/admin/oauth-providers/:accountId/voice
read options and save {"voice":"<id>"}. Ordinary gateway keys cannot write
the account preference. Live accepts an optional startup audio.output.voice
hint, but the provider may ignore it. Standard Realtime has its own voice list.

### Image generation

With a Codex account connected in the key's workspace, set the OpenAI client's
base URL to `https://<rawroute-host>/v1` and authenticate with a RawRoute gateway
key. `POST /v1/images/generations` accepts `gpt-image-2` (default) or
`gpt-image-1.5`, with or without the `codex/` prefix. It returns `data[].b64_json`,
or image events with `stream: true`. Image usage is not metered by RawRoute;
keys with an active budget cannot generate images unless Unlimited Mode applies.
