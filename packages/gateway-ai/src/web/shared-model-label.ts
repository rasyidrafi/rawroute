export function sharedModelLabel(id: string) {
  return id.replace(/^([\da-f]{8})(?:-[\da-f]{4}){3}-[\da-f]{8}([\da-f]{4})(?=\/|$)/i, "$1…$2")
}
