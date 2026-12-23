import { useState } from "react"
import { BracesIcon, ChevronDownIcon, XIcon } from "lucide-react"
import { Button } from "@rawroute/ui/button"
import { Textarea } from "@rawroute/ui/textarea"

export function AdditionalPayload({ label, value, onChange, error, hint }: { label: string; value: string; onChange: (value: string) => void; error?: string; hint: string }) {
  const [formatError, setFormatError] = useState("")
  function change(next: string) { setFormatError(""); onChange(next) }
  function format() {
    try { change(JSON.stringify(JSON.parse(value.trim() || "{}"), null, 2)) }
    catch { setFormatError("Enter valid JSON before formatting.") }
  }
  const [open, setOpen] = useState(Boolean(error))
  return <details className="group rounded-md border" open={open || Boolean(error)} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm font-medium"><BracesIcon className="size-4" />Additional payload<ChevronDownIcon className="ml-auto size-4 group-open:rotate-180" /></summary>
    <div className="grid gap-2 border-t p-3"><Textarea aria-label={label} value={value} onChange={event => change(event.target.value)} placeholder='{"temperature": 0.3}' variant="code" className="min-h-32" spellCheck={false} />
      <p className={error || formatError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{error || formatError || hint}</p>
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">Request transforms</summary>
        <p className="my-2">Add $transforms alongside static fields. Model rules run first, then alias or combo member rules, before protocol conversion. Use dotted paths and an optional when condition.</p>
        <pre className="whitespace-pre-wrap break-all rounded bg-muted p-2">{JSON.stringify({ $transforms: [{ op: "filter", path: "tools", where: { type: "namespace", name: "muse" }, field: "tools", remove: { name: { startsWith: "subagent_" } } }] }, null, 2)}</pre>
        <p className="mt-2">Use set, merge, append or prepend with value; delete with path; rename with to; replace with from and value. Conditions match exact fields or startsWith.</p>
      </details>
      <div className="flex justify-end gap-2"><Button type="button" size="sm" variant="ghost" onClick={() => change("")}><XIcon />Clear</Button><Button type="button" size="sm" variant="outline" onClick={format}><BracesIcon />Format JSON</Button></div>
    </div>
  </details>
}
