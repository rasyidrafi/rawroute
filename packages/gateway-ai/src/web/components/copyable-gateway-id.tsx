import { CopyIcon } from "lucide-react"
import { useDashboardClipboard } from "@rawroute/platform/web/use-dashboard-clipboard"
import { Button } from "@rawroute/ui/button"

export function CopyableGatewayId({ id }: { id: string }) {
  const copy = useDashboardClipboard()
  return <div className="flex items-center justify-between gap-2"><span className="min-w-0 break-all font-mono text-xs font-medium">{id}</span><Button aria-label={`Copy gateway ID ${id}`} size="icon-sm" variant="outline" className="shrink-0" onClick={() => void copy(id, "Gateway ID copied")}><CopyIcon /></Button></div>
}
