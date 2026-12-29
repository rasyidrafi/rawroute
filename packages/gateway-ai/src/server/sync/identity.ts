import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto"
import { constants, closeSync, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { Database } from "bun:sqlite"

const keyFileSuffix = ".sync-key"
const secretVersion = "sync-secret-v1"
let ephemeralSecretKey: Buffer | undefined

function configuredDatabasePath() {
  return process.env.SQLITE_PATH || join(process.env.RAWROUTE_DATA_DIR || "data", "rawroute.sqlite")
}

function secretKeyPath(databasePath: string) {
  return `${existsSync(databasePath) ? realpathSync(databasePath) : resolve(databasePath)}${keyFileSuffix}`
}

function readLocalSecretKey() {
  const databasePath = configuredDatabasePath()
  if (databasePath === ":memory:") return ephemeralSecretKey ||= randomBytes(32)

  const path = secretKeyPath(databasePath)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })

  if (!existsSync(path)) {
    const temporary = `${path}.${randomUUID()}.tmp`
    let descriptor: number | undefined
    try {
      descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      writeFileSync(descriptor, `${randomBytes(32).toString("hex")}\n`, "utf8")
      fsyncSync(descriptor)
      closeSync(descriptor)
      descriptor = undefined
      linkSync(temporary, path)
      const directory = openSync(dirname(path), constants.O_RDONLY)
      try { fsyncSync(directory) } finally { closeSync(directory) }
    } catch (error) {
      // Another process may have atomically published the same deployment key.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" && !existsSync(path)) throw new Error("SYNC_SECRET_STORAGE_UNAVAILABLE")
    } finally {
      if (descriptor !== undefined) closeSync(descriptor)
      try { unlinkSync(temporary) } catch { /* The competing process may have removed it. */ }
    }
  }

  try {
    const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = fstatSync(descriptor)
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || process.getuid && stat.uid !== process.getuid()) throw new Error("SYNC_SECRET_STORAGE_INVALID")
      const value = readFileSync(descriptor, "utf8")
      if (!/^[a-fA-F0-9]{64}\n?$/.test(value)) throw new Error("SYNC_SECRET_STORAGE_INVALID")
      return Buffer.from(value.trim(), "hex")
    } finally { closeSync(descriptor) }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYNC_")) throw error
    throw new Error("SYNC_SECRET_STORAGE_UNAVAILABLE")
  }
}

export function sealSecret(value: string): string {
  if (typeof value !== "string") throw new Error("SYNC_SECRET_INVALID")
  try {
    const nonce = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", readLocalSecretKey(), nonce)
    cipher.setAAD(Buffer.from(`rawroute:${secretVersion}`, "utf8"))
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()])
    return `${secretVersion}.${nonce.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${ciphertext.toString("base64url")}`
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYNC_")) throw error
    throw new Error("SYNC_SECRET_SEAL_FAILED")
  }
}

export function openSecret(value: string): string {
  try {
    const parts = value.split(".")
    if (parts.length !== 4 || parts[0] !== secretVersion) throw new Error("SYNC_SECRET_INVALID")
    const [, nonceText, tagText, ciphertextText] = parts
    if (!nonceText || !tagText || ciphertextText === undefined || !/^[A-Za-z0-9_-]+$/.test(nonceText) || !/^[A-Za-z0-9_-]+$/.test(tagText) || ciphertextText && !/^[A-Za-z0-9_-]+$/.test(ciphertextText)) throw new Error("SYNC_SECRET_INVALID")
    const nonce = Buffer.from(nonceText, "base64url")
    const tag = Buffer.from(tagText, "base64url")
    if (nonce.byteLength !== 12 || tag.byteLength !== 16) throw new Error("SYNC_SECRET_INVALID")
    const decipher = createDecipheriv("aes-256-gcm", readLocalSecretKey(), nonce)
    decipher.setAAD(Buffer.from(`rawroute:${secretVersion}`, "utf8"))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(Buffer.from(ciphertextText, "base64url")), decipher.final()]).toString("utf8")
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SYNC_SECRET_STORAGE_")) throw error
    throw new Error("SYNC_SECRET_OPEN_FAILED")
  }
}

function decodePublicKey(value: string) {
  try {
    const der = Buffer.from(value, "base64")
    if (!der.byteLength || der.toString("base64") !== value) throw new Error("invalid key")
    const key = createPublicKey({ key: der, format: "der", type: "spki" })
    if (key.asymmetricKeyType !== "ed25519") throw new Error("invalid key")
    return { key, der: Buffer.from(key.export({ format: "der", type: "spki" })) }
  } catch {
    throw new Error("SYNC_IDENTITY_KEY_INVALID")
  }
}

function readIdentity(database: Database) {
  try {
    return database.query<{ nodeId: string; privateKey: string; publicKey: string }, []>(
      "SELECT nodeId, privateKey, publicKey FROM sync_identity WHERE singleton = 1",
    ).get()
  } catch {
    throw new Error("SYNC_IDENTITY_SCHEMA_MISSING")
  }
}

export function identity(database: Database): { nodeId: string; privateKey: string; publicKey: string } {
  let stored = readIdentity(database)
  if (!stored) {
    let privateKey: string
    let publicKey: string
    try {
      const pair = generateKeyPairSync("ed25519", {
        privateKeyEncoding: { format: "der", type: "pkcs8" },
        publicKeyEncoding: { format: "der", type: "spki" },
      })
      privateKey = pair.privateKey.toString("base64")
      publicKey = pair.publicKey.toString("base64")
      database.query("INSERT OR IGNORE INTO sync_identity (singleton, nodeId, privateKey, publicKey) VALUES (1, ?, ?, ?)").run(randomUUID(), sealSecret(privateKey), publicKey)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("SYNC_")) throw error
      throw new Error("SYNC_IDENTITY_CREATE_FAILED")
    }
    stored = readIdentity(database)
    if (!stored) throw new Error("SYNC_IDENTITY_CREATE_FAILED")
  }

  if (typeof stored.nodeId !== "string" || !stored.nodeId || typeof stored.privateKey !== "string" || typeof stored.publicKey !== "string") throw new Error("SYNC_IDENTITY_RECORD_INVALID")
  const privateKey = openSecret(stored.privateKey)
  const { key: publicObject, der: publicDer } = decodePublicKey(stored.publicKey)
  try {
    const privateDer = Buffer.from(privateKey, "base64")
    if (!privateDer.byteLength || privateDer.toString("base64") !== privateKey) throw new Error("invalid key")
    const privateObject = createPrivateKey({ key: privateDer, format: "der", type: "pkcs8" })
    if (privateObject.asymmetricKeyType !== "ed25519") throw new Error("invalid key")
    const matchingPublic = createPublicKey(privateObject).export({ format: "der", type: "spki" })
    if (!Buffer.from(matchingPublic).equals(publicDer) || publicObject.asymmetricKeyType !== "ed25519") throw new Error("invalid key")
  } catch {
    throw new Error("SYNC_IDENTITY_KEY_INVALID")
  }
  return { nodeId: stored.nodeId, privateKey, publicKey: stored.publicKey }
}

export function fingerprint(publicKey: string): string {
  const { der } = decodePublicKey(publicKey)
  return createHash("sha256").update(der).digest("hex")
}
