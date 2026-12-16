import { liveDelegationExample, voiceBrowserExample, voiceServerExample } from "../calling-examples"
import { callingEndpoints } from "../calling-endpoints"
import { useState, type ReactNode } from "react"
import { Link } from "react-router"
import { ArrowLeftIcon, AudioLinesIcon, Code2Icon, MicIcon, MonitorIcon, Settings2Icon, Volume2Icon } from "lucide-react"
import { Button } from "@rawroute/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@rawroute/ui/card"
import { DashboardPage } from "@rawroute/ui/page-layout"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@rawroute/ui/select"
import { liveModel, liveTranscriptionModel, standardRealtimeModels } from "../../contracts/catalog"
import { aiPagePaths } from "../../contracts/pages"
import { IntegrationHeader, IntegrationCopyButton, IntegrationKeyLink, IntegrationSnippet, useIntegrationBaseUrl } from "./integrations/shared"

const modelChoices = [
  { value: liveModel, label: "GPT Live 1.1 Codex" },
  ...standardRealtimeModels.map(value => ({
    value, label: value.replace("gpt-realtime", "GPT Realtime").replaceAll("-", " ").replace("mini", "Mini"),
  })),
]

const liveSettings = "Put starting context in the instructions. Register exactly one function, delegate_task, with a single required string argument named task. Codex Live uses the voice saved on the Codex account."

const services = {
  realtime: {
    icon: AudioLinesIcon, name: "Realtime Voice", model: "gpt-realtime", path: "/realtime/calls",
    description: "Build voice conversations and connect tools with realtime models.",
    settings: "Choose a voice per session. Set audio formats, turn detection, function tools and output limits. Reasoning options depend on the model.",
  },
  skydive: {
    icon: MonitorIcon, name: "Skydive", model: "skydive", path: "/realtime/calls",
    description: "Stream a screen and display annotations in your app.",
    settings: "Use an H.264 screen track. Optional session settings include drawing, prompt, instructions, reasoning effort and macOS platform. Experimental. A session may fail after connecting.",
  },
  dictation: {
    icon: MicIcon, name: "Dictation", model: "codex-transcribe", path: "/audio/transcriptions",
    description: "Show text as someone speaks or upload a finished recording.",
    settings: "Use the live model for streaming and the file model for uploads.",
  },
  speech: {
    icon: Volume2Icon, name: "Speech", model: "codex-speech", path: "/audio/speech",
    description: "Send text and play the returned MP3 in your app.",
    settings: "Send input text and its language. Speech uses the default voice and supports playback speed from 0.25× to 4×.",
  },
}

type Service = keyof typeof services

const optionalSteps = {
  realtime: ["Add function tools", "Declare function schemas in the session. Validate incoming arguments, run approved tools and send a conversation.item.create event containing a function_call_output item with the matching call_id. Send response.create to continue the conversation."],
  skydive: ["Handle annotations and actions", "Render drawings over the shared screen. Keep input control off for view-only sessions. Ask the user before executing any requested computer action."],
}

function CopyField({ label, value }: { label: string; value: string }) {
  return <div className="space-y-1">
    <div className="break-words text-sm font-medium">{label}</div>
    <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-2">
      <code className="min-w-0 break-all text-xs">{value}</code>
      <IntegrationCopyButton compact value={value} label={`Copy ${label}`} />
    </div>
  </div>
}

function Step({ title, description, children }: { title: ReactNode; description: ReactNode; children?: ReactNode }) {
  return <li>
    <h3 className="font-medium">{title}</h3>
    <p className="my-2 text-sm text-muted-foreground">{description}</p>
    {children}
  </li>
}

function screenBrowserExample(base: string) {
  return `import { connectRealtime, type RealtimeBrowserOptions } from "@zenmux/rosetta-ai/realtime/browser"

type ClientSecret = { value: string; session: RealtimeBrowserOptions["session"] }

// Start from a user gesture. issueSecret calls your authenticated backend.
async function start(
  issueSecret: () => Promise<ClientSecret>,
  onEvent: RealtimeBrowserOptions["onEvent"],
) {
  const media = await navigator.mediaDevices.getDisplayMedia({ video: true })
  const stop = () => {
    media.getTracks().forEach(track => track.stop())
  }

  try {
    const { value, session } = await issueSecret()
    const call = await connectRealtime({
      baseURL: ${JSON.stringify(base)},
      clientSecret: value,
      session,
      tracks: { video: media.getVideoTracks()[0] },
      onEvent,
    })
    void call.closed.then(stop)
    return call
  } catch (error) {
    stop()
    throw error
  }
}
`
}

function SkydiveSteps({ model, base }: { model: string; base: string }) {
  const [optionalTitle, optionalDescription] = optionalSteps.skydive
  const session = { type: "realtime", model, drawing: true }
  const payload = { session, expires_after: { anchor: "created_at", seconds: 60 } }
  const command = [
    `curl -sS --fail-with-body "${base}/realtime/client_secrets"`,
    '-H "Authorization: Bearer $RAWROUTE_API_KEY"',
    '-H "Content-Type: application/json"',
    `-d '${JSON.stringify(payload, null, 2)}'`,
  ].join(" \\\n  ")
  return <>
    <Step title="Issue a temporary client secret" description={<>Run this request on your backend for each call. Return <code>value</code>, <code>session</code> and <code>expires_at</code> to the signed-in client.</>}>
      <IntegrationSnippet filename="Create a client secret" language="cURL" code={command} />
      <p className="mt-2 text-sm text-muted-foreground">Use the secret once to start a call. It expires after 60 seconds by default, up to 600 seconds. An active call can continue after expiry.</p>
    </Step>
    <Step title="Share a screen" description="Ask the user to choose a screen or window. The example uses the RawRoute fork of Rosetta and requires H.264 support.">
      <details>
        <summary className="cursor-pointer text-sm font-medium">View client example · TypeScript</summary>
        <div className="mt-2"><IntegrationSnippet filename="connect.ts" language="TypeScript" code={screenBrowserExample(base)} /></div>
      </details>
    </Step>
    <Step title={<>{optionalTitle} <span className="ml-1 text-xs font-normal text-muted-foreground">Optional</span></>} description={optionalDescription} />
    <Step title="End the screen share" description={<>Run <code>await call.close()</code> when the user hangs up. Release local screen capture tracks when the call closes, including remote disconnects.</>} />
  </>
}

function VoiceSteps({ live, model, base }: { live: boolean; model: string; base: string }) {
  const [optionalTitle, optionalDescription] = optionalSteps.realtime
  return <>
    <Step title="Create a WebRTC call" description={live
      ? <>Use Node.js 20 or later and install <code>ws</code> on your backend. From an authenticated app route, send the SDP offer and JSON session as multipart fields. RawRoute returns a <code>201</code> SDP answer and a <code>Location</code> with the call ID. Open the WebSocket sideband with the same key before returning the answer.</>
      : <>Use Node.js 20 or later on your backend. Send the SDP offer and JSON session as multipart fields. RawRoute returns a <code>201</code> SDP answer and a <code>Location</code> with the call ID.</>}>
      <IntegrationSnippet filename="call.mjs" language="JavaScript" code={voiceServerExample(base, model, live)} />
    </Step>
    <Step title="Connect the microphone and speaker" description={live
      ? <>Request microphone access when the user starts a call. Connect <code>start</code> and <code>end</code> to your authenticated backend routes. Return <code>callId</code> and <code>sdp</code> from the start route and keep the sideband on your backend. Check that the signed-in user owns the call before ending it.</>
      : <>Create the <code>oai-events</code> data channel before the SDP offer. Send and receive Realtime events on that channel. Connect <code>start</code> and <code>end</code> to authenticated backend routes, and check call ownership before ending it.</>}>
      <details>
        <summary className="cursor-pointer text-sm font-medium">View client example · TypeScript</summary>
        <div className="mt-2"><IntegrationSnippet filename="connect.ts" language="TypeScript" code={voiceBrowserExample(live)} /></div>
      </details>
    </Step>
    {live ? <Step title="Handle delegated tasks" description={<>Wait for <code>response.done</code> with status <code>completed</code>. Validate the arguments of each completed <code>delegate_task</code> function call and pass the task to your app. Return one result per <code>call_id</code>, then send <code>response.create</code> to continue the conversation. Use <code>addContext</code> to supply text during the call.</>}>
      <details>
        <summary className="cursor-pointer text-sm font-medium">View delegation example · JavaScript</summary>
        <div className="mt-2"><IntegrationSnippet filename="delegate.mjs" language="JavaScript" code={liveDelegationExample} /></div>
      </details>
      <p className="mt-2 text-sm text-muted-foreground">Append <code>conversation.item.input_audio_transcription.delta</code> and <code>response.output_audio_transcript.delta</code> events to display live transcripts. Replace the previews with the final text from the input <code>completed</code> and output <code>done</code> events. Play the assistant audio from the WebRTC track.</p>
    </Step> : <Step title={<>{optionalTitle} <span className="ml-1 text-xs font-normal text-muted-foreground">Optional</span></>} description={optionalDescription} />}
    <Step title="End the call" description={<>Run <code>await call.close()</code> when the user hangs up. The browser releases the microphone and calls your backend, which sends the hangup request to RawRoute.</>} />
  </>
}

function LiveDictation({ base }: { base: string }) {
  const example = `import WebSocket from "ws"

const socket = new WebSocket("${base.replace(/^http/, "ws")}/realtime?intent=transcription", {
  headers: { Authorization: "Bearer " + process.env.RAWROUTE_API_KEY }
})
const send = event => socket.send(JSON.stringify(event))
socket.on("open", () => send({
  type: "session.update",
  session: {
    type: "transcription",
    audio: { input: {
      format: { type: "audio/pcm", rate: 24000 },
      transcription: { model: "${liveTranscriptionModel}" },
      turn_detection: null
    } }
  }
}))
socket.on("message", data => {
  const event = JSON.parse(data)
  if (event.type === "session.updated") {
    process.stdin.on("data", chunk =>
      send({ type: "input_audio_buffer.append", audio: chunk.toString("base64") }))
    process.stdin.on("end", () => send({ type: "input_audio_buffer.commit" }))
  } else if (event.type === "conversation.item.input_audio_transcription.delta") {
    process.stdout.write(event.delta)
  } else if (event.type === "conversation.item.input_audio_transcription.completed") {
    console.log("\\nFinal", event.transcript)
    socket.close()
  } else if (event.type === "error" || event.type.endsWith(".failed")) {
    console.error(event.error)
    socket.close()
  }
})
socket.on("close", () => process.stdin.destroy())`
  return <Step title="Transcribe live audio" description={<>Choose Live in your OpenAI-compatible client. Use the base URL below and <code>{liveTranscriptionModel}</code>. Append each delta to the preview, then replace it with the completed transcript.</>}>
    <details>
      <summary className="cursor-pointer text-sm font-medium">View streaming example · Node.js</summary>
      <p className="my-2 text-sm text-muted-foreground">Install <code>ws</code> and pipe raw mono PCM16 little-endian audio at 24 kHz into this script. End the stream to commit the recording.</p>
      <IntegrationSnippet filename="dictate.mjs" language="JavaScript" code={example} />
    </details>
  </Step>
}

function AudioSteps({ service, base, model }: { service: "dictation" | "speech"; base: string; model: string }) {
  const dictation = service === "dictation"
  const body = dictation
    ? [`-F "model=${model}"`, '-F "file=@recording.wav"', '-F "response_format=json"']
    : ['-H "Content-Type: application/json"',
      `-d '${JSON.stringify({ model, input: "Hello, welcome to RawRoute.", language: "en-US", voice: "default", speed: 1 }, null, 2)}'`,
      "--output speech.mp3"]
  const command = [
    `curl -sS --fail "${base}${services[service].path}"`,
    '-H "Authorization: Bearer $RAWROUTE_API_KEY"',
    ...body,
  ].join(" \\\n  ")
  return <>
    {dictation && <LiveDictation base={base} />}
    <Step title={dictation ? "Upload a recording" : "Generate an MP3"} description={dictation
      ? <>Replace <code>recording.wav</code> with your audio file. Add <code>-F &quot;language=en&quot;</code> to specify a language, or leave it out for automatic detection.</>
      : "Replace the sample text and set its language. Speech uses the default speech voice."}>
      <IntegrationSnippet filename={dictation ? "Transcribe audio" : "Create speech"} language="cURL" code={command} />
    </Step>
    <Step title={dictation ? "Use the transcript" : "Play the result"} description={dictation
      ? <>Read the <code>text</code> field from the JSON response. Set <code>response_format</code> to <code>text</code> for plain text.</>
      : <>Check that the request succeeded, then open <code>speech.mp3</code> or serve it to an audio player.</>} />
  </>
}

function GuideEndpoints({ service, base, model }: { service: Service; base: string; model: string }) {
  const endpoints = callingEndpoints(service, model)
  const live = service === "realtime" && model.replace(/^codex\//, "") === liveModel
  return <Card>
    <CardHeader><CardTitle variant="icon"><Code2Icon className="size-5" />API endpoints</CardTitle></CardHeader>
    <CardContent spacing="compact-stack">
      {endpoints.map(({ method, path }) => <CopyField key={path} label={`${method} ${path}`} value={`${method === "WS" ? base.replace(/^http/, "ws") : base}${path}`} />)}
      {live && <div className="space-y-2">
        <p className="text-sm text-muted-foreground">Account voice settings require a workspace dashboard session.</p>
        <CopyField label="GET · PATCH account voice" value={`${new URL(base).origin}/api/admin/oauth-providers/{accountId}/voice`} />
      </div>}
    </CardContent>
  </Card>
}

export function CallingGuide({ service }: { service: Service }) {
  const guide = services[service]
  const base = useIntegrationBaseUrl()
  const [realtimeModel, setRealtimeModel] = useState(services.realtime.model)
  const model = `codex/${service === "realtime" ? realtimeModel : guide.model}`
  const live = service === "realtime" && realtimeModel === liveModel
  const audio = service === "dictation" || service === "speech"
  return <DashboardPage spacing="normal">
    <div><Button variant="ghost" nativeButton={false} role="link" className="-ml-3" render={<Link to={aiPagePaths.realtime} />}><ArrowLeftIcon data-icon="inline-start" />Back to Voice &amp; Calling</Button></div>
    <Card>
      <IntegrationHeader guide={guide} />
      <CardContent>
        {service === "realtime" && <div className="mb-6 grid gap-4 rounded-lg border bg-muted/20 p-4 sm:grid-cols-[minmax(0,14rem)_1fr]">
          <div className="space-y-1">
            <div className="text-sm font-medium" id="calling-guide-model">Model</div>
            <Select items={modelChoices} value={realtimeModel} onValueChange={value => { if (value) setRealtimeModel(value) }}>
              <SelectTrigger aria-labelledby="calling-guide-model"><SelectValue /></SelectTrigger>
              <SelectContent><SelectGroup>{modelChoices.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectGroup></SelectContent>
            </Select>
          </div>
          <div className="grid gap-3 text-sm sm:grid-cols-2" aria-live="polite">
            <div><p className="font-medium">Usage limit</p><p className="text-muted-foreground">{live ? "Uses your Codex usage limits." : "Uses a separate limit from Codex. Remaining allowance is not available here."}</p></div>
            <div><p className="font-medium">Concurrent calls</p><p className="text-muted-foreground">{live ? "One active Codex Live call per account." : "Multiple calls per account, subject to upstream limits."}</p></div>
          </div>
          {live && <p className="text-sm text-muted-foreground sm:col-span-2">Codex Live uses WebRTC audio with a WebSocket sideband. Direct WebSocket audio and WebRTC data channels are not supported for this model.</p>}
        </div>}
        <ol className="min-w-0 list-decimal space-y-6 pl-6 marker:font-medium">
          <Step title="Get a workspace key" description={<>Save a workspace key as <code>RAWROUTE_API_KEY</code> on your server. Keep it out of client code.</>}>
            <IntegrationKeyLink />
          </Step>
          {audio ? <AudioSteps service={service} base={base} model={model} /> : service === "skydive" ? <SkydiveSteps base={base} model={model} /> : <VoiceSteps live={live} base={base} model={model} />}
        </ol>
      </CardContent>
    </Card>
    <Card>
      <CardHeader>
        <CardTitle variant="icon"><Settings2Icon className="size-5" />{audio ? "Request options" : "Session settings"}</CardTitle>
        <CardDescription>{live ? liveSettings : guide.settings}</CardDescription>
      </CardHeader>
      <CardContent spacing="compact-stack">
        {service === "dictation" && <CopyField label="Live model ID" value={liveTranscriptionModel} />}
        <CopyField label={service === "dictation" ? "File model ID" : "Gateway model ID"} value={model} />
        <CopyField label="Base URL" value={base} />
      </CardContent>
    </Card>
    <GuideEndpoints service={service} base={base} model={model} />
  </DashboardPage>
}
