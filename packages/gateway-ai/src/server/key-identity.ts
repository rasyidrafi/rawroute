import { createHash } from "node:crypto"

export function normalizeApiKeyValue(value: string) {
  return value.trim()
}

export function apiKeyValueHash(value: string) {
  return createHash("sha256").update(normalizeApiKeyValue(value), "utf8").digest("hex")
}

export function gatewayKeyHash(key: { keyHash?: string; key: string }) {
  return key.keyHash ?? apiKeyValueHash(key.key)
}
