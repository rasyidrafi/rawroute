import { useState } from "react"
import { Link } from "react-router"
import { ArrowLeftIcon, CodeXmlIcon, CopyIcon } from "lucide-react"
import { useDashboardClipboard } from "@rawroute/platform/web/use-dashboard-clipboard"
import { Button } from "@rawroute/ui/button"
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@rawroute/ui/card"
import { DashboardPage } from "@rawroute/ui/page-layout"
import { Tabs, TabsList, TabsTrigger } from "@rawroute/ui/tabs"
import { aiPagePaths } from "../../contracts/pages"
import { imageExample, imagePath, type ImageSettings } from "./image-examples"

const prerequisites: Record<string, string> = {
  cURL: "Requires jq and base64.", Python: "Install requests with pip install requests.", JavaScript: "Run as an ES module with Node.js 18 or later.",
}

export function ImagesGuide({ settings }: { settings: ImageSettings }) {
  const copy = useDashboardClipboard()
  const [language, setLanguage] = useState("cURL")
  const url = window.location.origin + imagePath
  const example = imageExample(url, settings, language)
  return <DashboardPage spacing="normal" width="default">
    <Link to={aiPagePaths.images} className="flex w-fit items-center gap-2 text-sm text-muted-foreground hover:text-foreground"><ArrowLeftIcon className="size-4" />Images</Link>
    <h1 className="text-2xl font-semibold tracking-tight">Images API Guide</h1>
    <Card>
      <CardHeader><CardTitle variant="icon"><CodeXmlIcon className="size-5" />Generate an image</CardTitle><CardAction><Button variant="outline" size="sm" onClick={() => void copy(url, "URL copied")}><CopyIcon />Copy URL</Button></CardAction></CardHeader>
      <CardContent className="min-w-0"><div className="grid grid-cols-1 gap-4 text-sm">
        <div className="rounded-lg bg-muted px-3 py-2 font-mono text-xs break-all"><strong className="mr-2">POST</strong>{url}</div>
        <ol className="list-decimal space-y-2 pl-5 leading-relaxed">
          <li>Connect an account in <Link className="underline underline-offset-4" to={aiPagePaths.codex}>Codex Providers</Link>.</li>
          <li>Create a gateway key in <Link className="underline underline-offset-4" to={aiPagePaths.endpoint}>Endpoint &amp; Key</Link> in the same workspace. Set <code className="break-all">RAWROUTE_API_KEY</code> in your server environment. Never expose it in browser code.</li>
          <li>Run the example to save <code>image.{settings.output_format}</code>. {prerequisites[language]}</li>
        </ol>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Tabs value={language} onValueChange={value => setLanguage(String(value))}><TabsList aria-label="Example language">{Object.keys(prerequisites).map(name => <TabsTrigger value={name} key={name}>{name}</TabsTrigger>)}</TabsList></Tabs>
          <Button variant="outline" size="sm" onClick={() => void copy(example, "Code copied")}><CopyIcon />Copy code</Button>
        </div>
        <pre className="rounded-lg bg-muted p-4 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap"><code>{example}</code></pre>
        <p className="text-xs text-muted-foreground">{settings.prompt.trim() ? "This example includes your studio prompt and settings." : "Set a prompt in the studio to customize the example."}</p>
        <details className="space-y-3 border-t pt-4 leading-relaxed"><summary className="cursor-pointer font-medium">Models and request parameters</summary>
          <p>Use <code>gpt-image-2</code> (default) or <code>gpt-image-1.5</code>, with or without the <code>codex/</code> prefix. Provide a non-empty <code>prompt</code>.</p>
          <p>Set <code>size</code> to auto, 1024x1024, 1536x1024 or 1024x1536. Choose auto, low, medium or high for <code>quality</code>. Use <code>output_format</code> to request png, jpeg or webp. For a solid background set <code>background</code> to opaque.</p>
        </details>
        <details className="space-y-3 border-t pt-4 leading-relaxed"><summary className="cursor-pointer font-medium">Response and streaming</summary>
          <p>Decode <code>data[0].b64_json</code> as Base64 to get the image bytes. URL responses are not supported.</p>
          <p>For server-sent events set <code>stream</code> to true and read the event stream instead of parsing the entire response as JSON. Wait for <code className="break-all">image_generation.completed</code> for the final image.</p>
        </details>
        <details className="space-y-3 border-t pt-4 leading-relaxed"><summary className="cursor-pointer font-medium">Access and budget limits</summary>
          <p>RawRoute does not meter image usage. Keys with an active budget cannot generate images unless Unlimited Mode applies. If a model is unavailable, check the connected Codex account and enabled models in this workspace.</p>
        </details>
      </div></CardContent>
    </Card>
  </DashboardPage>
}
