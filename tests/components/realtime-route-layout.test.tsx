import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router"
import { DashboardRouteSkeleton } from "../../apps/console/src/frontend/route-skeleton"
import { aiPagePaths } from "../../packages/gateway-ai/src/contracts/pages"
import { AiContentSkeleton } from "../../packages/gateway-ai/src/web/skeletons"

function routeFallback(path: string) {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}><DashboardRouteSkeleton /></MemoryRouter>)
}

function expectSectionsInOrder(markup: string, sections: readonly string[]) {
  let previous = -1
  for (const section of sections) {
    const position = markup.indexOf(section, previous + 1)
    expect(position).toBeGreaterThan(previous)
    previous = position
  }
}

function expectNoninteractive(markup: string) {
  expect(markup).toContain('aria-busy="true"')
  expect(markup).not.toMatch(/<(?:a|button|details|input|select)(?:\s|>)/)
}

test("calling overview route fallback and inline loading use the overview layout", () => {
  const fallback = routeFallback(aiPagePaths.realtime)
  const inline = renderToStaticMarkup(<AiContentSkeleton variant="realtime" />)
  for (const markup of [fallback, inline]) {
    expect(markup).toContain('data-variant="realtime"')
    expect(markup).toContain("lg:grid-cols-2")
    expect(markup.match(/lucide-chevron-right/g)).toHaveLength(5)
    expectSectionsInOrder(markup, ["Voice &amp; Calling", "Account voice", "Choose a service", "Built-in models", "Active calls"])
    for (const label of ["Gateway ID", "Provider ID", "Status", "API key", "Account", "Duration"]) expect(markup).toContain(label)
    for (const label of ["Connect an app", "Session options", "API endpoints", "Preview catalog"]) expect(markup).not.toContain(`>${label}<`)
    expectNoninteractive(markup)
  }
})

const guides = [
  [aiPagePaths.callingLive, "calling-live", "Codex Live", "Connect the microphone and speaker", "Handle delegated tasks", "End the call", 5, 7],
  [aiPagePaths.callingRealtime, "calling-realtime", "Realtime", "Connect the microphone and speaker", "Add function tools", "End the call", 5, 6],
  [aiPagePaths.callingSkydive, "calling-skydive", "Skydive", "Share a screen", "Handle annotations and actions", "End the screen share", 5, 6],
  [aiPagePaths.callingDictation, "calling-dictation", "Dictation", "Upload a recording", "", "Use the transcript", 4, 3],
  [aiPagePaths.callingSpeech, "calling-speech", "Speech", "Generate an MP3", "", "Play the result", 3, 2],
] as const

for (const [path, variant, service, setup, optional, finish, steps, endpoints] of guides) {
  test(`calling guide route fallback renders the ${service} setup layout`, () => {
    const markup = routeFallback(path)
    const call = Boolean(optional)
    expect(markup).toContain(`data-variant="${variant}"`)
    expectSectionsInOrder(markup, [
      "Back to Voice &amp; Calling", `Set up ${service}`, "Get a workspace key",
      ...(variant === "calling-skydive" ? ["Issue a temporary client secret", "Create a client secret", "cURL"] : call ? ["Create a WebRTC call", "call.mjs", "JavaScript"] : []),
      ...(variant === "calling-dictation" ? ["Transcribe live audio", "View streaming example"] : []),
      setup,
      ...(call ? ["View client example · TypeScript", optional, variant === "calling-live" ? "View delegation example · JavaScript" : "Optional"] : [variant === "calling-dictation" ? "Transcribe audio" : "Create speech", "cURL"]),
      finish, call ? "Session settings" : "Request options", ...(variant === "calling-dictation" ? ["Live model ID", "File model ID"] : ["Gateway model ID"]), "Base URL", "API endpoints",
    ])
    expect(markup.match(/<li(?:\s|>)/g)).toHaveLength(steps)
    const [settingsMarkup, endpointMarkup] = markup.split("API endpoints")
    expect(settingsMarkup.match(/data-slot="calling-guide-loading-field"/g)).toHaveLength(variant === "calling-dictation" ? 3 : 2)
    expect(endpointMarkup.match(/data-slot="calling-guide-loading-field"/g)).toHaveLength(endpoints)
    expect(markup.includes(">Model<")).toBe(variant === "calling-realtime")
    expect(markup.includes("Account voice settings require")).toBe(variant === "calling-live")
    expect(markup).not.toContain("<nav")
    expectNoninteractive(markup)
  })
}
