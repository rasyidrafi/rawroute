export function maskApiKey(key: string) {
  if (key.length <= 4) return "••••"
  if (key.length <= 12) {
    const edge = Math.floor(key.length / 4)
    return `${key.slice(0, edge)}${"•".repeat(Math.max(4, key.length - 2 * edge))}${key.slice(-edge)}`
  }
  return `${key.slice(0, 7)}${"•".repeat(20)}${key.slice(-4)}`
}
