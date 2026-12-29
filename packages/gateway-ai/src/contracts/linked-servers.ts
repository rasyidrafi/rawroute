export const terminalSyncErrors: ReadonlySet<string> = new Set(["SYNC_VERSION", "SYNC_REVOKED", "SYNC_IDENTITY", "SYNC_CONFLICT"])

export type LinkedServerStatus = {
  workspaceName?: string
  nodeId: string
  fingerprint: string
  link: null | {
    role: "A" | "B"
    peerId: string
    peerFingerprint: string
    origin: string
    syncFrom: string
    status: "active" | "revoked"
    lastPush: string | null
    lastPull: string | null
    nextRun: string | null
    pending: number
    conflicts: number
    error: string | null
    running: boolean
  }
}

export type PairingInvitationPreview = {
  origin: string
  fingerprint: string
}

/** Parse only enough invitation data to let an admin check the destination identity. */
export function parsePairingInvitation(value: string): PairingInvitationPreview | null {
  try {
    const url = new URL(value.trim())
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.pathname !== "/pair" || url.search) return null
    const encoded = url.hash.slice(1)
    if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null
    const padded = encoded.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(encoded.length / 4) * 4, "=")
    const bytes = Uint8Array.from(atob(padded), character => character.charCodeAt(0))
    const invitation = JSON.parse(new TextDecoder().decode(bytes)) as { token?: unknown; nodeId?: unknown; fingerprint?: unknown }
    if (typeof invitation.token !== "string" || !invitation.token || typeof invitation.nodeId !== "string" || !invitation.nodeId) return null
    if (typeof invitation.fingerprint !== "string" || !/^[a-f0-9]{64}$/i.test(invitation.fingerprint)) return null
    return { origin: url.origin, fingerprint: invitation.fingerprint.toLowerCase() }
  } catch {
    return null
  }
}
