import { useState, type ReactNode } from "react"
import { Link } from "react-router"
import { ArrowLeftIcon, CheckIcon, RefreshCwIcon, SaveIcon, Trash2Icon, XIcon } from "lucide-react"

import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "./alert-dialog"
import { Button } from "./button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./card"
import { Label } from "./label"
import { LoadingSpinner } from "./loading-spinner"
import { EmptyState, type EmptyStateProps } from "./empty-state"
import { TableCell, TableRow } from "./table"

export function FormSubmitButton({ pending, disabled, idleLabel, pendingLabel, save }: { pending: boolean; disabled?: boolean; idleLabel: string; pendingLabel: string; save?: boolean }) {
  return <Button aria-busy={pending} disabled={pending || disabled} type="submit">{pending ? <LoadingSpinner /> : save ? <SaveIcon /> : <CheckIcon />}{pending ? pendingLabel : idleLabel}</Button>
}

export function FormField({ label, children }: { label: string; children: ReactNode }) {
  return <div className="grid gap-2"><Label>{label}</Label>{children}</div>
}

export function DetailValue({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return <div className="rounded-lg border bg-muted/20 p-4"><div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</div><div className={`mt-2 text-sm font-medium ${mono ? "font-mono" : ""}`}>{value}</div></div>
}

export function EmptyTableRow({ colSpan = 5, ...emptyState }: EmptyStateProps & { colSpan?: number }) {
  return <TableRow><TableCell colSpan={colSpan} density="flush" className="whitespace-normal"><EmptyState {...emptyState} variant={emptyState.variant ?? "compact"} treatment="table" /></TableCell></TableRow>
}

export function EmptyRow({ label, colSpan = 5, description = "There are no entries to display in this list yet." }: { label: string; colSpan?: number; description?: string }) {
  return <EmptyTableRow title={label} description={description} colSpan={colSpan} />
}


export function ConfirmAction({ title, description, buttonLabel, pending, disabled, onConfirm, children }: { title: string; description: string; buttonLabel?: string; pending: boolean; disabled?: boolean; onConfirm: () => Promise<boolean>; children?: ReactNode }) {
  const [open, setOpen] = useState(false)
  return <AlertDialog open={open} onOpenChange={setOpen}><Button aria-label={title} disabled={disabled || pending} size={buttonLabel ? "sm" : "icon-sm"} variant="destructive" onClick={() => setOpen(true)}>{pending ? <LoadingSpinner /> : children}{buttonLabel}</Button><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{title}</AlertDialogTitle><AlertDialogDescription>{description}</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel disabled={pending}><XIcon />Cancel</AlertDialogCancel><AlertDialogAction variant="destructive" disabled={pending} onClick={async () => { if (await onConfirm()) setOpen(false) }}>{pending ? <LoadingSpinner /> : <Trash2Icon />}{buttonLabel || "Delete"}</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
}

export function NotFoundState({ label = "Provider not found", description = "This resource may have been deleted or renamed.", backHref, backLabel = "Back to list" }: { label?: string; description?: string; backHref: string; backLabel?: string; onBack?: () => void }) {
  return <main className="flex-1 bg-workspace p-4 dark:bg-background md:p-6 lg:p-8">
    <div className="mx-auto flex max-w-7xl flex-col gap-8">
      <Card>
        <CardHeader>
          <CardTitle>{label}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        <CardContent>
          <Button nativeButton={false} variant="outline" render={<Link to={backHref} />}><ArrowLeftIcon />{backLabel}</Button>
        </CardContent>
      </Card>
    </div>
  </main>
}

export function LoadError({ title, error, retrying, onRetry }: { title: string; error: Error; retrying: boolean; onRetry: () => void }) {
  return <main className="grid min-h-[calc(100svh-var(--header-height))] place-items-center p-6 text-center"><div><p className="font-medium">{title}</p><p className="mt-2 text-sm text-muted-foreground">{error.message}</p><Button aria-busy={retrying} className="mt-4" disabled={retrying} onClick={onRetry}>{retrying ? <LoadingSpinner /> : <RefreshCwIcon />}Try again</Button></div></main>
}
