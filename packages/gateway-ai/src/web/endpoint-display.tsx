export { maskApiKey } from "../contracts/key-preview"

export function EndpointValue() {
  return <code className="min-w-0 flex-1 truncate text-sm">{window.location.origin}/v1</code>
}
