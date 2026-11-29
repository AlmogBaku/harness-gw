import { createPrivateKey, type KeyObject } from "node:crypto"
import { lstat, readFile } from "node:fs/promises"
import { isAbsolute } from "node:path"

const MAX_SECRET_BYTES = 8 * 1024

/** The whole file, once it is a small, owner-only regular file. */
async function readSecretText(path: string) {
  if (!isAbsolute(path) || path.includes("\0"))
    throw new Error(`Invalid secret file: ${path}`)
  const metadata = await lstat(path)
  if (!metadata.isFile() || metadata.isSymbolicLink())
    throw new Error(`Invalid secret file: ${path}`)
  if ((metadata.mode & 0o077) !== 0)
    throw new Error(`Secret file permissions are too broad: ${path}`)
  if (metadata.size <= 0 || metadata.size > MAX_SECRET_BYTES)
    throw new Error(`Invalid secret file: ${path}`)
  return readFile(path, "utf8")
}

export async function readSecretFile(path: string): Promise<string> {
  const value = await readSecretText(path)
  const normalized = value.endsWith("\n")
    ? value.slice(0, value.endsWith("\r\n") ? -2 : -1)
    : value
  if (!normalized || /[\r\n\0]/u.test(normalized))
    throw new Error(`Invalid secret file: ${path}`)
  return normalized
}

export async function readSecretKeyFile(path: string): Promise<Uint8Array> {
  const encoded = await readSecretFile(path)
  if (!/^[A-Za-z0-9_-]{43}$/u.test(encoded))
    throw new Error(`Invalid secret key file: ${path}`)
  try {
    const decoded = Buffer.from(encoded, "base64url")
    if (decoded.byteLength !== 32 || decoded.toString("base64url") !== encoded)
      throw new Error()
    return new Uint8Array(decoded)
  } catch {
    throw new Error(`Invalid secret key file: ${path}`)
  }
}

/**
 * One P-256 private key in a PEM file, such as Apple's `.p8` token-signing
 * key: the one secret file that spans lines. The error names the file only.
 */
export async function readSecretP256KeyFile(path: string): Promise<KeyObject> {
  const pem = await readSecretText(path)
  try {
    const key = createPrivateKey({ key: pem, format: "pem" })
    if (
      key.asymmetricKeyType !== "ec" ||
      key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
    )
      throw new Error()
    return key
  } catch {
    throw new Error(`Invalid secret key file: ${path}`)
  }
}

/**
 * Every spelling of `key` a log could carry: its PKCS#8 DER as one base64
 * line and as the PEM's lines, and its private scalar as a JWK writes it.
 */
export function p256KeyForms(key: KeyObject): string[] {
  const der = key.export({ type: "pkcs8", format: "der" }).toString("base64")
  const pemLines = der.match(/.{1,64}/gu) ?? []
  const { d } = key.export({ format: "jwk" })
  return [der, ...pemLines, ...(d ? [d] : [])]
}
