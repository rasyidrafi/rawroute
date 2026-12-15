import { AudioLinesIcon, BookOpenIcon, ChevronRightIcon, MicIcon, MonitorIcon, PhoneIcon, Volume2Icon } from "lucide-react"
import { Link } from "react-router"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@rawroute/ui/card"
import { aiPagePaths } from "../../contracts/pages"

const services = [
  { icon: PhoneIcon, title: "Codex Live", tagline: "Talk to a coding agent", href: aiPagePaths.callingLive },
  { icon: AudioLinesIcon, title: "Realtime", tagline: "Build a voice bot with tools", href: aiPagePaths.callingRealtime },
  { icon: MonitorIcon, title: "Skydive", tagline: "Share a screen for guidance", href: aiPagePaths.callingSkydive },
  { icon: MicIcon, title: "Dictation", tagline: "Transcribe live audio or a recording", href: aiPagePaths.callingDictation },
  { icon: Volume2Icon, title: "Speech", tagline: "Read a message aloud", href: aiPagePaths.callingSpeech },
] as const

export function ChooseServiceCard() {
  return <Card className="h-full"><CardHeader><CardTitle variant="icon"><BookOpenIcon className="size-5" />Choose a service</CardTitle><CardDescription>Open a service for setup, settings and API endpoints.</CardDescription></CardHeader><CardContent>
    <div>{services.map(({ icon: Icon, title, tagline, href }) => <Link key={title} to={href} aria-label={`Set up ${title}`} className="flex min-w-0 items-center gap-3 rounded-lg border border-transparent px-2.5 py-2.5 text-left transition-colors hover:border-border hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring">
      <Icon className="size-5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1"><span className="block truncate font-medium">{title}</span><span className="block truncate text-sm text-muted-foreground">{tagline}</span></span>
      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </Link>)}</div>
  </CardContent></Card>
}
