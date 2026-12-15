// Cryptographic framing candidate only. This does not authorize a release or authenticate the supplied key.
import { verify, type KeyObject } from 'node:crypto'

const prefix = Buffer.from('zeo.release-manifest/v1\0', 'utf8')
const maxManifestBytes = 65536

export function verifyUpgradeManifestSignature(raw: Uint8Array, signature: Uint8Array, key: KeyObject): boolean {
  try {
    if (raw.byteLength === 0 || raw.byteLength > maxManifestBytes || signature.byteLength !== 64 ||
        key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') return false
    return verify(null, Buffer.concat([prefix, Buffer.from(raw)]), key, signature)
  } catch {
    return false
  }
}
