// Local relay for the isolated release signer. The caller provides only public
// proofs and reviewed bytes. No enrollment operation and no legacy fallback.
import { createPublicKey, verify } from 'node:crypto'
import { connect, Socket } from 'node:net'
import { isAbsolute } from 'node:path'
import { z } from 'zod'

const hash = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const proof = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(8192)
const request = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('begin'), digest: hash }),
  z.strictObject({
    op: z.literal('complete'),
    credential: proof,
    authenticator: proof,
    client: proof,
    owner: proof,
    host: proof,
    agent: proof,
    witness: proof,
  }),
  z.strictObject({ op: z.literal('recover'), id: hash, digest: hash, host: proof, agent: proof }),
])
export async function custodyRequest(
  endpoint: string | Socket,
  publicKey: string,
  input: unknown,
  reviewed: Buffer,
) {
  const q = request.parse(input)
  if (typeof endpoint === 'string' && !isAbsolute(endpoint))
    throw Error('Local signer path required')
  if (reviewed.length > 8 * 1024 * 1024 || (q.op === 'begin' && reviewed.length))
    throw Error('Invalid reviewed bytes')
  const snapshot = Buffer.from(reviewed)
  const body = q.op === 'complete' ? snapshot : Buffer.alloc(0)
  const meta = Buffer.from(JSON.stringify(q))
  if (meta.length > 16384) throw Error('Oversize request')
  const header = Buffer.alloc(8)
  header.writeUInt32BE(meta.length)
  header.writeUInt32BE(body.length, 4)
  const key = createPublicKey({
    format: 'jwk',
    key: { kty: 'OKP', crv: 'Ed25519', x: hash.parse(publicKey) },
  })
  const socket = typeof endpoint === 'string' ? connect(endpoint) : endpoint
  const timer = setTimeout(() => socket.destroy(Error('Custody deadline')), 6000)
  try {
    socket.write(Buffer.concat([header, meta, body]))
    let response = Buffer.alloc(0)
    for await (const chunk of socket) {
      if (response.length + chunk.length > 1024) break
      response = Buffer.concat([response, chunk])
      const end = response.indexOf(10)
      if (end === -1) continue
      if (end !== response.length - 1) break
      const value: unknown = JSON.parse(response.toString('utf8'))
      if (q.op === 'begin')
        return z.strictObject({ challenge: hash, ttl: z.literal(90) }).parse(value)
      const result = z
        .strictObject({ signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/) })
        .parse(value)
      if (!verify(null, snapshot, key, Buffer.from(result.signature, 'base64url'))) break
      return result
    }
    throw Error('Custody refused')
  } finally {
    clearTimeout(timer)
    socket.destroy()
  }
}
