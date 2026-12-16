export function voiceServerExample(base: string, model: string, live: boolean) {
  const session = {
    type: "realtime",
    model,
    ...(live ? {
      instructions: "Delegate coding tasks to my app.",
      audio: { input: { transcription: { model: "gpt-4o-mini-transcribe" } } },
      tool_choice: "auto",
      tools: [{
        type: "function",
        name: "delegate_task",
        description: "Send a coding task to the app.",
        parameters: {
          type: "object",
          properties: { task: { type: "string", description: "The task to perform." } },
          required: ["task"],
          additionalProperties: false,
        },
      }],
    } : { audio: { output: { voice: "cedar" } } }),
  }
  if (!live) return `const base = ${JSON.stringify(base)}
const headers = { Authorization: "Bearer " + process.env.RAWROUTE_API_KEY }
const session = ${JSON.stringify(session, null, 2)}

export async function endCall(callId) {
  const result = await fetch(base + "/realtime/calls/" + encodeURIComponent(callId) + "/hangup", {
    method: "POST", headers,
  })
  if (!result.ok && result.status !== 404) throw new Error(await result.text())
}

export async function startCall(sdp) {
  const body = new FormData()
  body.set("sdp", sdp)
  body.set("session", JSON.stringify(session))
  const result = await fetch(base + "/realtime/calls", { method: "POST", headers, body })
  if (result.status !== 201) throw new Error(await result.text())
  const location = result.headers.get("location")
  if (!location) throw new Error("Missing call Location")
  const callId = decodeURIComponent(new URL(location, base).pathname.split("/").pop())
  return { callId, sdp: await result.text() }
}
`
  return `import WebSocket from "ws"

const base = ${JSON.stringify(base)}
const headers = { Authorization: "Bearer " + process.env.RAWROUTE_API_KEY }
const session = ${JSON.stringify(session, null, 2)}

export async function endCall(callId) {
  const result = await fetch(base + "/realtime/calls/" + encodeURIComponent(callId) + "/hangup", {
    method: "POST", headers,
  })
  if (!result.ok && result.status !== 404) throw new Error(await result.text())
}

export async function startCall(sdp, onEvent = console.log) {
  const body = new FormData()
  body.set("sdp", sdp)
  body.set("session", JSON.stringify(session))
  const result = await fetch(base + "/realtime/calls", { method: "POST", headers, body })
  if (result.status !== 201) throw new Error(await result.text())
  const location = result.headers.get("location")
  if (!location) throw new Error("Missing call Location")
  const callId = decodeURIComponent(new URL(location, base).pathname.split("/").pop())
  const url = new URL(base.replace(/^http/, "ws") + "/realtime")
  url.searchParams.set("call_id", callId)
  const socket = new WebSocket(url, { headers })
  socket.on("error", console.error)
  const send = event => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event))
  }
  socket.on("message", async data => {
    try {
      await onEvent(JSON.parse(data.toString()), send)
    } catch (error) {
      console.error(error)
    }
  })
  try {
    await new Promise((resolve, reject) => {
      socket.once("open", resolve)
      socket.once("error", reject)
      socket.once("close", () => reject(new Error("Sideband closed during setup")))
    })
    return { callId, sdp: await result.text(), socket }
  } catch (error) {
    socket.close()
    await endCall(callId)
    throw error
  }
}
`
}

export function voiceBrowserExample(live: boolean) {
  return `type Answer = { callId: string; sdp: string }

// Call from a user gesture with the page's audio element.
export async function connect(
  audio: HTMLAudioElement,
  start: (sdp: string) => Promise<Answer>,
  end: (callId: string) => Promise<void>,
${live ? "" : '  onEvent: (event: Record<string, unknown>, send: (event: Record<string, unknown>) => void) => void,\n'}
) {
  const mic = await navigator.mediaDevices.getUserMedia({ audio: true })
  const peer = new RTCPeerConnection()
${live ? "" : `  const events = peer.createDataChannel("oai-events")
  const send = (event: Record<string, unknown>) => {
    if (events.readyState === "open") events.send(JSON.stringify(event))
  }
  events.onmessage = ({ data }) => {
    if (typeof data !== "string") return
    try { onEvent(JSON.parse(data), send) } catch (error) { console.error(error) }
  }
`}
  let callId: string | undefined
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    peer.close()
    mic.getTracks().forEach(track => track.stop())
    audio.srcObject = null
    if (callId) await end(callId)
  }

  try {
    for (const track of mic.getAudioTracks()) peer.addTrack(track, mic)
    peer.ontrack = ({ track }) => {
      audio.srcObject = new MediaStream([track])
      void audio.play().catch(console.error)
    }
    await peer.setLocalDescription(await peer.createOffer())
    if (peer.iceGatheringState !== "complete") {
      await new Promise<void>(resolve => {
        peer.onicegatheringstatechange = () => {
          if (peer.iceGatheringState !== "complete") return
          peer.onicegatheringstatechange = null
          resolve()
        }
      })
    }
    const offer = peer.localDescription
    if (!offer) throw new Error("Missing SDP offer")
    const answer = await start(offer.sdp)
    callId = answer.callId
    await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp })
    peer.onconnectionstatechange = () => {
      if (["disconnected", "failed", "closed"].includes(peer.connectionState)) {
        void close().catch(console.error)
      }
    }
    return { close${live ? "" : ", send"} }
  } catch (error) {
    await close()
    throw error
  }
}
`
}

export const liveDelegationExample = `// Pass delegateTasks(runTask) as the onEvent callback to startCall.
export function delegateTasks(runTask) {
  const handled = new Set()
  return async (event, send) => {
    if (event.type !== "response.done" || event.response?.status !== "completed") return
    const calls = []
    for (const item of event.response.output ?? []) {
      if (item.type !== "function_call" || item.status !== "completed" || item.name !== "delegate_task") continue
      if (typeof item.call_id !== "string" || handled.has(item.call_id)) continue
      handled.add(item.call_id)
      calls.push(item)
    }
    for (const item of calls) {
      let output
      try {
        const args = JSON.parse(item.arguments)
        if (typeof args?.task !== "string" || !args.task.trim() || Object.keys(args).length !== 1) {
          throw new Error("Invalid task")
        }
        output = JSON.stringify({ result: await runTask(args.task) })
      } catch {
        output = JSON.stringify({ error: "Task failed" })
      }
      send({ type: "conversation.item.create", item: {
        type: "function_call_output", call_id: item.call_id, output,
      } })
    }
    if (calls.length) send({ type: "response.create" })
  }
}

export function addContext(send, text) {
  send({ type: "conversation.item.create", item: {
    type: "message", role: "user", content: [{ type: "input_text", text }],
  } })
}
`
