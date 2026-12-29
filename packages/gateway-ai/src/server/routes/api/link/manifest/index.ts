import { servePeer } from "../../../../sync/peer"

export const POST = (request: Request) => servePeer(request, "manifest")
