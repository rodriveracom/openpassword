// The value of a release signer item: the Ed25519 client key, which signs inside OpenPassword and is never sent, and the
// material the signer does receive. The layout is exact, so what may leave is named rather than left over.
import { createPrivateKey, type KeyObject } from 'node:crypto'
import { z } from 'zod'

export const releaseSigningSchema = 'openpassword.release-signing/1'
const text = z.string().min(1).max(60000)
const deliver = z.strictObject({
  apple_p12: text,
  apple_p12_password: text,
  notary_key: text,
  notary_key_id: text,
  notary_issuer: text,
})
const layout = z.strictObject({ schema: z.literal(releaseSigningSchema), ed25519_key: text, deliver })
export type ReleaseDelivery = z.infer<typeof deliver>

// Whether a stored value holds a release signing key, whatever setting its item has: such a value is never sent whole
// and never used by a connection.
export function holdsSigningKey(value: unknown) {
  if (typeof value !== 'string') return false
  try {
    return (JSON.parse(value) as { schema?: unknown } | null)?.schema === releaseSigningSchema
  } catch {
    return false
  }
}

// The key and what may be delivered, or why the value cannot be used. No reason repeats any of the value.
export function releaseSigner(value: unknown): { key: KeyObject; deliver: ReleaseDelivery } | string {
  let parsed: z.infer<typeof layout>
  try {
    parsed = layout.parse(JSON.parse(String(value)))
  } catch {
    return 'The value is not in the release signing layout'
  }
  let key: KeyObject
  try {
    key = createPrivateKey({ key: parsed.ed25519_key, format: 'pem' })
  } catch {
    return 'The signing key is not a PKCS#8 PEM private key'
  }
  if (key.asymmetricKeyType !== 'ed25519') return 'The signing key is not an Ed25519 key'
  // A copy of the key put beside it, by mistake, would be delivered with the rest.
  const seed = Buffer.from(String(key.export({ format: 'jwk' }).d), 'base64url')
  const body = parsed.ed25519_key.replace(/-----[^-]+-----|\s/g, '')
  const copies = [body, seed.toString('base64').replace(/=+$/, ''), seed.toString('base64url'), seed.toString('hex')]
  for (const member of Object.values(parsed.deliver)) {
    const flat = member.replace(/\s/g, '')
    if (copies.some((c) => flat.includes(c)) || Buffer.from(flat, 'base64').includes(seed))
      return 'A delivered member contains the signing key'
  }
  return { key, deliver: parsed.deliver }
}
