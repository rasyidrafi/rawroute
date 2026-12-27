import { useState, type FormEvent } from "react"
import { RefreshCwIcon, XIcon } from "lucide-react"

import { Button } from "@rawroute/ui/button"
import { DialogClose, DialogFooter, DialogHeader, DialogTitle, DialogDescription } from "@rawroute/ui/dialog"
import { Input } from "@rawroute/ui/input"
import { FormSubmitButton } from "@rawroute/ui/resource-feedback"

function generateKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `sk-rr-${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`
}

export function ApiKeyForm({ onSave, name, openMode }: { onSave: (name: string, key?: string) => Promise<boolean>; name?: string; openMode?: boolean }) {
  const editing = name !== undefined
  const [keyName, setKeyName] = useState(name ?? "")
  const [value, setValue] = useState("")
  const [pending, setPending] = useState(false)
  const replacement = value.trim()

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || !keyName.trim()) return
    setPending(true)
    try { await onSave(keyName.trim(), replacement || undefined) } finally { setPending(false) }
  }

  return <form onSubmit={submit}>
    <DialogHeader>
      <DialogTitle>{editing ? "Edit API key" : "Create API key"}</DialogTitle>
      <DialogDescription>{editing
        ? "Leave the key value blank to keep the current key."
        : "Give this key a recognizable name. Leave the value blank to generate a secure key."}</DialogDescription>
    </DialogHeader>
    <div className="grid gap-4 py-5">
      <div className="grid gap-2">
        <label htmlFor="gateway-api-key-name" className="text-sm font-medium">Key Name</label>
        <Input id="gateway-api-key-name" name="name" value={keyName} onChange={event => setKeyName(event.target.value)} maxLength={80} placeholder="Production gateway" autoFocus required disabled={pending} />
      </div>
      <div className="grid gap-2">
        <label htmlFor="gateway-api-key-value" className="text-sm font-medium">{editing ? "New Key Value" : "Key Value"}</label>
        <div className="flex items-center gap-2">
          <Input id="gateway-api-key-value" name="key" autoComplete="off" value={value} onChange={event => setValue(event.target.value)} maxLength={256} placeholder={editing ? "Keep current key" : "Optional custom secret"} disabled={pending} />
          {editing && <Button type="button" variant="outline" disabled={pending} onClick={() => setValue(generateKey())}><RefreshCwIcon />Generate</Button>}
        </div>
        {editing && <div role="status" className="text-sm text-destructive empty:hidden">{replacement && (openMode ? "The previous key can register again while Dangerously Open Mode is active." : "Saving will immediately disable the current key for new requests.")}</div>}
      </div>
    </div>
    <DialogFooter>
      {editing && <DialogClose render={<Button type="button" variant="outline" disabled={pending} />}><XIcon />Cancel</DialogClose>}
      <FormSubmitButton pending={pending} disabled={!keyName.trim() || (keyName.trim() === name && !replacement)} idleLabel={editing ? "Save changes" : "Create key"} pendingLabel={editing ? "Saving..." : "Creating key..."} />
    </DialogFooter>
  </form>
}
