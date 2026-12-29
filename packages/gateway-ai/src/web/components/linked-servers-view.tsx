import { useState } from "react"
import useSWR from "swr"
import { AlertTriangleIcon, CheckIcon, CopyIcon, Link2Icon, RefreshCwIcon, ServerIcon, UnlinkIcon } from "lucide-react"
import { useDashboardApi } from "@rawroute/platform/web/api-context"
import { Button } from "@rawroute/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@rawroute/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rawroute/ui/dialog"
import { Input } from "@rawroute/ui/input"
import { DashboardPage } from "@rawroute/ui/page-layout"
import { Skeleton } from "@rawroute/ui/skeleton"
import type { LinkedServerStatus } from "../../contracts/linked-servers"
import { parsePairingInvitation, terminalSyncErrors } from "../../contracts/linked-servers"

const statusUrl = "/api/linked-servers/status"

type Invitation = { url: string; expiresAt: string }
type PendingAction = "invite" | "join" | "unlink" | null

export function LinkedServersView() {
  const { workspaceId } = useDashboardApi()
  return workspaceId ? <WorkspaceLink key={workspaceId} /> : <LinkedServersSkeleton />
}

function WorkspaceLink() {
  const { apiPost, fetcher, workspaceId } = useDashboardApi()
  const { data, error, isLoading, isValidating, mutate } = useSWR<LinkedServerStatus>(
    workspaceId ? [workspaceId, statusUrl] : null,
    () => fetcher<LinkedServerStatus>(statusUrl),
    { refreshInterval: 30_000, revalidateOnFocus: true },
  )
  const [invitation, setInvitation] = useState<Invitation | null>(null)
  const [linkDraft, setLinkDraft] = useState("")
  const [reviewOpen, setReviewOpen] = useState(false)
  const [unlinkOpen, setUnlinkOpen] = useState(false)
  const [pending, setPending] = useState<PendingAction>(null)
  const [notice, setNotice] = useState<{ kind: "status" | "error"; message: string } | null>(null)
  const preview = parsePairingInvitation(linkDraft)

  async function createInvitation() {
    setPending("invite")
    setNotice(null)
    try {
      setInvitation(await apiPost<Invitation>("/api/linked-servers/invite", {}))
      setNotice({ kind: "status", message: "Pairing link created." })
    } catch {
      setNotice({ kind: "error", message: "Could not create a pairing link. Try again." })
    } finally {
      setPending(null)
    }
  }

  async function linkServer() {
    setPending("join")
    setNotice(null)
    try {
      await apiPost("/api/linked-servers/join", { url: linkDraft.trim() })
      setLinkDraft("")
      setInvitation(null)
      setReviewOpen(false)
      setNotice({ kind: "status", message: "Server linked." })
      await mutate().catch(() => undefined)
    } catch {
      setNotice({ kind: "error", message: "Could not link this server. Check the invitation and try again." })
    } finally {
      setPending(null)
    }
  }

  async function unlinkServer() {
    setPending("unlink")
    setNotice(null)
    try {
      await apiPost("/api/linked-servers/unlink", {})
      setInvitation(null)
      setUnlinkOpen(false)
      setNotice({ kind: "status", message: "Server unlinked." })
      await mutate().catch(() => undefined)
    } catch {
      setNotice({ kind: "error", message: "Could not unlink this server. Try again." })
    } finally {
      setPending(null)
    }
  }

  async function copyInvitation() {
    if (!invitation) return
    try {
      await navigator.clipboard.writeText(invitation.url)
      setNotice({ kind: "status", message: "Pairing link copied." })
    } catch {
      setNotice({ kind: "error", message: "Could not copy the link. Select it and copy it manually." })
    }
  }

  if (!workspaceId || (isLoading && !data)) return <LinkedServersSkeleton />

  return <DashboardPage spacing="normal" aria-busy={isValidating || undefined}>
    <PageHeading />
    {error && !data ? <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
      <p>Could not load linked server details.</p>
      <Button className="mt-3" size="sm" variant="outline" disabled={isValidating} onClick={() => void mutate()}><RefreshCwIcon />Try again</Button>
    </div> : data ? <>
      <ServerIdentityCard status={data} />
      {data.link?.status === "active" ? <ActiveLink status={data.link} onUnlink={() => setUnlinkOpen(true)} /> : <PairingCards
        invitation={invitation}
        linkDraft={linkDraft}
        preview={preview}
        pending={pending}
        onCreateInvitation={() => void createInvitation()}
        onCopyInvitation={() => void copyInvitation()}
        onLinkDraft={setLinkDraft}
        onReview={() => setReviewOpen(true)}
        revoked={data.link?.status === "revoked"}
      />}
    </> : <LinkedServersSkeleton />}

    {notice && <p role={notice.kind === "error" ? "alert" : "status"} className={notice.kind === "error" ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>{notice.message}</p>}

    <LinkDialogs {...{ reviewOpen, setReviewOpen, unlinkOpen, setUnlinkOpen, pending, preview, linkServer, unlinkServer }} />
  </DashboardPage>
}

function LinkDialogs({ reviewOpen, setReviewOpen, unlinkOpen, setUnlinkOpen, pending, preview, linkServer, unlinkServer }: {
  reviewOpen: boolean; setReviewOpen: (value: boolean) => void
  unlinkOpen: boolean; setUnlinkOpen: (value: boolean) => void
  pending: PendingAction; preview: ReturnType<typeof parsePairingInvitation>
  linkServer: () => Promise<void>; unlinkServer: () => Promise<void>
}) {
  return <>
    <Dialog open={reviewOpen} onOpenChange={setReviewOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Confirm server identity</DialogTitle>
          <DialogDescription>Check the address and fingerprint before linking this workspace.</DialogDescription>
        </DialogHeader>
        {preview && <div className="grid gap-3 rounded-lg border bg-muted/20 p-3 text-sm">
          <IdentityValue label="Server address" value={preview.origin} />
          <IdentityValue label="Server fingerprint" value={preview.fingerprint} />
        </div>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending === "join"} onClick={() => setReviewOpen(false)}>Cancel</Button>
          <Button type="button" disabled={!preview || pending === "join"} onClick={() => void linkServer()}>{pending === "join" ? "Linking…" : "Link server"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog open={unlinkOpen} onOpenChange={setUnlinkOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Unlink this server?</DialogTitle>
          <DialogDescription>Sync stops immediately. Usage already received remains in this workspace’s totals.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending === "unlink"} onClick={() => setUnlinkOpen(false)}>Cancel</Button>
          <Button type="button" variant="destructive" disabled={pending === "unlink"} onClick={() => void unlinkServer()}>{pending === "unlink" ? "Unlinking…" : "Unlink server"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}

export function LinkedServersSkeleton() {
  return <DashboardPage spacing="normal" aria-busy="true" aria-label="Loading linked servers" data-slot="dashboard-content-skeleton" data-variant="linked-servers">
    <PageHeading />
    <Card>
      <CardHeader><CardTitle variant="icon"><ServerIcon className="size-5" />This server</CardTitle><CardDescription>Identity for this RawRoute installation.</CardDescription></CardHeader>
      <CardContent><Skeleton className="h-5 w-64 max-w-full" /></CardContent>
    </Card>
    <div className="grid gap-4 lg:grid-cols-2">
      <Card><CardHeader><CardTitle variant="icon"><Link2Icon className="size-5" />Create pairing link</CardTitle><CardDescription>Generate a link to use on the other server.</CardDescription></CardHeader><CardContent><Button disabled>Create pairing link</Button></CardContent></Card>
      <Card><CardHeader><CardTitle variant="icon"><Link2Icon className="size-5" />Link a server</CardTitle><CardDescription>Paste a pairing link from the other server.</CardDescription></CardHeader><CardContent><div className="grid gap-3"><Skeleton className="h-8 w-full" /><Button disabled>Review link</Button></div></CardContent></Card>
    </div>
  </DashboardPage>
}

function PageHeading() {
  return <div>
    <h2 className="text-2xl font-semibold tracking-tight">Linked Servers</h2>
    <p className="mt-1 max-w-2xl text-sm text-muted-foreground">Share API usage between two servers. Each server keeps its own limits.</p>
  </div>
}

function ServerIdentityCard({ status }: { status: LinkedServerStatus }) {
  return <Card>
    <CardHeader><CardTitle variant="icon"><ServerIcon className="size-5" />Server identity</CardTitle><CardDescription>{status.workspaceName ? `Workspace: ${status.workspaceName}` : "Fingerprint for this RawRoute installation."}</CardDescription></CardHeader>
    <CardContent><div className="grid gap-4 sm:grid-cols-2">
      <IdentityValue label="This server" value={status.fingerprint} />
      {status.link && <IdentityValue label={status.link.status === "active" ? "Linked server" : "Previous server"} value={status.link.peerFingerprint} />}
    </div></CardContent>
  </Card>
}

function PairingCards({ invitation, linkDraft, preview, pending, onCreateInvitation, onCopyInvitation, onLinkDraft, onReview, revoked }: {
  invitation: Invitation | null
  linkDraft: string
  preview: ReturnType<typeof parsePairingInvitation>
  pending: PendingAction
  onCreateInvitation: () => void
  onCopyInvitation: () => void
  onLinkDraft: (value: string) => void
  onReview: () => void
  revoked: boolean
}) {
  return <>
    {revoked && <p role="status" className="rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm">The previous link was revoked. Create a new pairing link to connect again.</p>}
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader><CardTitle variant="icon"><Link2Icon className="size-5" />Create pairing link</CardTitle><CardDescription>Create an invitation for the other server. It expires after 10 minutes.</CardDescription></CardHeader>
        <CardContent><div className="grid gap-3">
          <Button className="w-fit" disabled={pending !== null} onClick={onCreateInvitation}>{pending === "invite" ? "Creating link…" : "Create pairing link"}</Button>
          {invitation && <div className="grid gap-2 rounded-lg border bg-muted/20 p-3">
            <label htmlFor="linked-server-invitation" className="text-sm font-medium">Pairing link</label>
            <div className="flex min-w-0 gap-2"><Input id="linked-server-invitation" variant="code" readOnly value={invitation.url} className="min-w-0" /><Button type="button" variant="outline" size="icon" aria-label="Copy pairing link" onClick={onCopyInvitation}><CopyIcon /></Button></div>
            <p className="text-xs text-muted-foreground">Expires {formatDateTime(invitation.expiresAt)} UTC. Keep this link private.</p>
          </div>}
        </div></CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle variant="icon"><Link2Icon className="size-5" />Link a server</CardTitle><CardDescription>Paste the pairing link created on the other server.</CardDescription></CardHeader>
        <CardContent>
          <form className="grid gap-3" onSubmit={event => { event.preventDefault(); if (preview) onReview() }}>
            <label htmlFor="linked-server-url" className="text-sm font-medium">Pairing link</label>
            <Input id="linked-server-url" type="url" autoComplete="off" spellCheck={false} maxLength={4096} placeholder="https://server.example/pair#…" value={linkDraft} onChange={event => onLinkDraft(event.target.value)} aria-describedby={linkDraft && !preview ? "linked-server-url-error" : undefined} />
            {linkDraft && !preview && <p id="linked-server-url-error" className="text-xs text-destructive">Enter a valid RawRoute pairing link.</p>}
            <Button className="w-fit" type="submit" disabled={!preview || pending !== null}>{pending === "join" ? "Linking…" : "Review link"}</Button>
          </form>
        </CardContent>
      </Card>
    </div>
  </>
}

function ActiveLink({ status, onUnlink }: { status: NonNullable<LinkedServerStatus["link"]>; onUnlink: () => void }) {
  const paused = terminalSyncErrors.has(status.error ?? "")
  return <Card>
    <CardHeader>
      <CardTitle variant="icon">{paused ? <AlertTriangleIcon className="size-5" /> : <CheckIcon className="size-5" />}{paused ? "Sync paused" : "Connected"}</CardTitle>
      <CardDescription>Only matching keys count toward local limits after sync. Earlier usage is not reconciled.</CardDescription>
      <CardAction><Button variant="destructive" onClick={onUnlink}><UnlinkIcon />Unlink</Button></CardAction>
    </CardHeader>
    <CardContent><div className="grid gap-5">
      <div className="grid gap-3 sm:grid-cols-2">
        <Detail label="Server address" value={status.origin} code />
        <Detail label="Usage shared since" value={`${formatDateTime(status.syncFrom)} UTC`} />
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Detail label="Sync status" value={paused ? "Paused" : status.running ? "Syncing now" : status.error ? "Retry pending" : "Connected"} />
        <Detail label={status.role === "A" ? "Last received" : "Last sent"} value={formatDateTime(status.lastPush)} />
        <Detail label={status.role === "A" ? "Last sent" : "Last received"} value={formatDateTime(status.lastPull)} />
        <Detail label="Next sync" value={paused ? "Not scheduled" : nextSyncSummary(status)} />
        <Detail label="Usage waiting to match" value={formatCount(status.pending)} />
        <Detail label="Items needing review" value={formatCount(status.conflicts)} />
      </div>
      {status.error && <p role="status" className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm"><AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />{syncMessage(status.error)}</p>}
    </div></CardContent>
  </Card>
}

function syncMessage(error: string) {
  switch (error) {
    case "SYNC_CONFLICT": return "Usage histories disagree. Reconcile both servers’ records before unlinking and pairing again."
    case "SYNC_VERSION": return "Update both servers to compatible versions, then unlink and pair again."
    case "SYNC_IDENTITY": return "Server identity could not be verified. Check both fingerprints before unlinking and pairing again."
    case "SYNC_REVOKED": return "The other server removed the link. Unlink here before pairing again."
    default: return "The last sync failed. Previously received usage is still counted. Sync will retry automatically."
  }
}

function IdentityValue({ label, value }: { label: string; value: string }) {
  return <div className="min-w-0"><p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p><code className="mt-1 block break-all text-xs">{value}</code></div>
}

function Detail({ label, value, code = false }: { label: string; value: string; code?: boolean }) {
  return <div className="min-w-0"><p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p><p className={`mt-1 break-words text-sm ${code ? "font-mono" : ""}`}>{value}</p></div>
}

function formatDateTime(value: string | null, timeZone = "UTC") {
  if (!value) return "Not yet"
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return "Unavailable"
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone }).format(date)
}

const countFormatter = new Intl.NumberFormat()
function formatCount(value: number) {
  return Number.isSafeInteger(value) && value >= 0 ? countFormatter.format(value) : "Unavailable"
}

function nextSyncSummary(status: NonNullable<LinkedServerStatus["link"]>) {
  if (status.running) return "Syncing now"
  if (status.role === "A") return "Started by the linked server at 02:00 WIB"
  return status.nextRun ? `${formatDateTime(status.nextRun, "Asia/Jakarta")} WIB` : "Not scheduled"
}
