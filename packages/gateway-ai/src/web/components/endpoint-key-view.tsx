import { DashboardPage } from "@rawroute/ui/page-layout"
import { useDashboardClipboard } from "@rawroute/platform/web/use-dashboard-clipboard"
import { useEffect, useState } from "react"
import { CheckIcon, CopyIcon, KeyRoundIcon, PencilIcon, PlusIcon, RouteIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react"
import useSWR from "swr"
import { toast } from "sonner"

import { AiContentSkeleton as DashboardContentSkeleton } from "../skeletons"
import { ApiKeyForm } from "./api-key-form"
import { LoadError, ConfirmAction } from "@rawroute/ui/resource-feedback"
import { EndpointValue, maskApiKey } from "../endpoint-display"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Badge } from "@rawroute/ui/badge"
import { Button } from "@rawroute/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@rawroute/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { EmptyState } from "@rawroute/ui/empty-state"
import { RefreshScrim } from "@rawroute/ui/loading-layout"
import type { ApiKey } from "../../contracts/domain"

type EndpointKeyResponse = { endpoint: string; apiKeys: (ApiKey & { fromOpenMode?: boolean; keyPreview?: string })[]; openMode: "active" | "off" | "unavailable" }

function OpenModeCard({ mode, refresh }: { mode: EndpointKeyResponse["openMode"]; refresh: () => Promise<unknown> }) {
  const { apiPatch } = useDashboardApi()
  const [confirming, setConfirming] = useState(false)
  const [saving, setSaving] = useState(false)
  const active = mode === "active"
  const unavailable = mode === "unavailable"

  useEffect(() => {
    if (!active && !unavailable) return
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh()
    }, active ? 3000 : 10000)
    return () => window.clearInterval(timer)
  }, [active, unavailable, refresh])

  async function toggle(enabled: boolean) {
    setSaving(true)
    try {
      await apiPatch("/api/admin/endpoint-key", { openMode: enabled })
      toast.success(enabled ? "Dangerously Open Mode activated" : "Registration stopped. Existing keys still work.")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update Dangerously Open Mode")
    } finally {
      setConfirming(false)
      await refresh()
      setSaving(false)
    }
  }

  return <Card>
    <CardHeader>
      <CardTitle variant="icon"><TriangleAlertIcon className="size-5 text-destructive" />Dangerously Open Mode {active && <Badge variant="destructive">Active</Badge>}</CardTitle>
      <CardDescription>{unavailable ? "Active in another workspace. Deactivate it there first." : active ? "Anyone with an unknown key can use this workspace. Deactivating stops new registrations but keeps existing keys valid." : "Automatically register unknown API keys on their first request."}</CardDescription>
      <CardAction><Button variant="outline" disabled={saving || unavailable} onClick={() => active ? void toggle(false) : setConfirming(true)}>{active ? "Deactivate" : "Activate"}</Button></CardAction>
    </CardHeader>
    <Dialog open={confirming && !active && !unavailable} onOpenChange={setConfirming}>
      <DialogContent>
        <DialogHeader><DialogTitle>Activate Dangerously Open Mode?</DialogTitle>
          <DialogDescription>Anyone who supplies an unknown API key can use this workspace, spend its budget and access gateway tools. Requests without a key still fail. Registered keys keep working after deactivation until you delete or replace them.</DialogDescription>
        </DialogHeader>
        <DialogFooter><Button variant="outline" disabled={saving} onClick={() => setConfirming(false)}>Cancel</Button><Button variant="destructive" disabled={saving} onClick={() => void toggle(true)}>Activate Dangerously Open Mode</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </Card>
}

export function EndpointKeyView() {
  const copy = useDashboardClipboard()
  const { apiPost, apiDelete, apiPatch } = useDashboardApi()
  const { data, error, isLoading, isValidating, mutate } = useSWR<EndpointKeyResponse>("/api/admin/endpoint-key")
  const [keyOpen, setKeyOpen] = useState(false)
  const [editingKey, setEditingKey] = useState<ApiKey | null>(null)
  const [revealedKey, setRevealedKey] = useState<{ value: string; title: string; description: string }>()
  const [pending, setPending] = useState<Set<string>>(() => new Set())

  if (error) return <LoadError title="Dashboard unavailable" error={error} retrying={isValidating} onRetry={() => void mutate()} />
  if (isLoading || !data) return <DashboardContentSkeleton variant="endpoint-key" />
  const refreshing = isValidating && (pending.size > 0 || data.openMode === "off")

  const isPending = (key: string) => pending.has(key)

  async function createKey(name: string, key?: string) {
    setPending((current) => new Set(current).add("create-api-key"))
    try {
      const response = await apiPost<{ apiKey: ApiKey }>("/api/admin/api-keys", { name, ...(key ? { key } : {}) })
      toast.success("API key created")
      setRevealedKey({ value: response.apiKey.key, title: "API key created", description: "Copy this value now. It will only be available from the admin dashboard." })
      await mutate()
      setKeyOpen(false)
      return true
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Request failed")
      return false
    } finally {
      setPending((current) => { const next = new Set(current); next.delete("create-api-key"); return next })
    }
  }

  async function deleteKey(apiKey: ApiKey) {
    const pendingKey = `delete-api-key:${apiKey.id}`
    setPending((current) => new Set(current).add(pendingKey))
    try {
      await apiDelete(`/api/admin/api-keys/${apiKey.id}`)
      toast.success("API key deleted")
      await mutate()
      return true
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Request failed")
      return false
    } finally {
      setPending((current) => { const next = new Set(current); next.delete(pendingKey); return next })
    }
  }

  async function editKey(name: string, key?: string) {
    if (!editingKey) return false
    const pendingKey = `edit-api-key:${editingKey.id}`
    setPending((current) => new Set(current).add(pendingKey))
    try {
      const response = await apiPatch<{ apiKey: ApiKey }>(`/api/admin/api-keys/${editingKey.id}`, { name, key })
      setEditingKey(null)
      if (key) {
        setRevealedKey({ value: response.apiKey.key, title: "API key replaced", description: data?.openMode === "off" ? "Copy the new key for your clients. The previous token no longer works for new requests." : "Copy the new key for your clients. The previous token can register again while Dangerously Open Mode is active." })
      } else {
        toast.success("API key name updated")
      }
      await mutate()
      return true
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Request failed")
      return false
    } finally {
      setPending((current) => { const next = new Set(current); next.delete(pendingKey); return next })
    }
  }

  return <DashboardPage>
      <Card>
        <CardHeader>
          <CardTitle variant="icon"><RouteIcon className="size-5" />API Endpoint</CardTitle>
          <CardDescription>Use this base URL with the native protocol endpoint supported by each model.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex items-center gap-3 rounded-lg border bg-muted/30 p-3">
            <Badge variant="secondary" className="shrink-0">Gateway</Badge>
            <EndpointValue />
            <Button aria-label="Copy API endpoint" size="icon-sm" variant="outline" onClick={() => { void copy(`${window.location.origin}/v1`, "Endpoint copied") }}><CopyIcon /></Button>
          </div>
        </CardContent>
      </Card>
      <OpenModeCard mode={data.openMode} refresh={mutate} />
      <Card className="relative" aria-busy={refreshing || undefined}>
        {refreshing && <RefreshScrim />}
        <CardHeader>
          <CardTitle>Gateway API keys</CardTitle>
          <CardDescription>Use a workspace API key to connect your app.</CardDescription>
          <CardAction><Button onClick={() => setKeyOpen(true)}><PlusIcon />Create key</Button></CardAction>
        </CardHeader>
      <Dialog open={keyOpen} onOpenChange={setKeyOpen}><DialogContent><ApiKeyForm onSave={createKey} /></DialogContent></Dialog>
      <Dialog open={Boolean(editingKey)} onOpenChange={(open) => { if (!open && editingKey && !isPending(`edit-api-key:${editingKey.id}`)) setEditingKey(null) }}>
        <DialogContent>{editingKey && <ApiKeyForm key={editingKey.id} name={editingKey.name} openMode={data.openMode === "active" || data.openMode === "unavailable"} onSave={editKey} />}</DialogContent>
      </Dialog>
      <Dialog open={Boolean(revealedKey)} onOpenChange={(open) => { if (!open) setRevealedKey(undefined) }}><DialogContent><DialogHeader><DialogTitle>{revealedKey?.title}</DialogTitle><DialogDescription>{revealedKey?.description}</DialogDescription></DialogHeader><div className="flex items-center gap-2 py-5"><code className="min-w-0 flex-1 rounded-md border bg-muted/30 p-3 text-xs break-all">{revealedKey?.value}</code><Button aria-label="Copy revealed API key" size="icon-sm" variant="outline" onClick={() => { if (revealedKey) { void copy(revealedKey.value, "Copied") } }}><CopyIcon /></Button></div><DialogFooter><Button onClick={() => setRevealedKey(undefined)}><CheckIcon />Done</Button></DialogFooter></DialogContent></Dialog>
        <CardContent spacing="compact-stack">
          {!data.apiKeys.length && <EmptyState title="No gateway API keys" description={data.openMode === "active" ? "New keys appear here on their first request." : "Create a key before sending requests through this workspace."} icon={KeyRoundIcon} variant="compact" treatment="embedded" refreshing={refreshing} />}
          {data.apiKeys.map((key) => {
            const pendingKey = `delete-api-key:${key.id}`
            return <div key={key.id} className="flex items-center gap-3 rounded-lg border bg-muted/30 p-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium">{key.name}{key.fromOpenMode && <Badge variant="destructive">Open Mode</Badge>}</div>
                <code className="block truncate text-xs text-muted-foreground">{key.key ? maskApiKey(key.key) : key.keyPreview ?? "Preview available after next use"}</code>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {key.key && <Button aria-label={`Copy ${key.name}`} size="icon-sm" variant="outline" onClick={() => { void copy(key.key, "Copied") }}><CopyIcon /></Button>}
                <Button aria-label={`Edit ${key.name}`} size="icon-sm" variant="outline" onClick={() => setEditingKey(key)}><PencilIcon /></Button>
                <ConfirmAction title={`Delete ${key.name}?`} description={data.openMode === "off" ? "Clients using this key will immediately lose access." : "While Dangerously Open Mode is active, this key can register again on its next request."} pending={isPending(pendingKey)} onConfirm={() => deleteKey(key)}><Trash2Icon /></ConfirmAction>
              </div>
            </div>
          })}
        </CardContent>
      </Card>
    </DashboardPage>
}
