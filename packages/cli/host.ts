import { createServer } from 'node:http'
import {
  randomBytes,
  createHash,
  generateKeyPairSync,
  sign,
  createPrivateKey,
  createPublicKey,
} from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  statSync,
  existsSync,
  unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { OpenPassword } from '@openpassword/client'
import { stateDir } from '@openpassword/client/paths'

const hash = (x: string | Uint8Array) => createHash('sha256').update(x).digest('hex')
type Identity = { origin: string; id: string; key: string }
const home =
  process.env.OPENPASSWORD_HOST_HOME ||
  stateDir('openpassword-host', join(homedir(), '.config/openpassword/hosts'))
const file = (origin: string) => join(home, hash(origin) + '.json')
export async function enroll(origin: string, ticket: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (!/^[a-f0-9-]{36}\.[\w-]{43}$/.test(ticket))
    throw Error('That is not a connection code. Copy it from Workspace → Computers.')
  const id = ticket.slice(0, 36),
    path = file(origin)
  // Persist the complete identity before redemption, including for a lost HTTP response.
  const { privateKey } = generateKeyPairSync('ed25519')
  try {
    writeFileSync(
      path,
      JSON.stringify({
        id,
        origin,
        key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      }),
      { mode: 0o600, flag: 'wx', flush: true },
    )
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const identity = readIdentity(origin)
  if (identity.id !== id)
    throw Error(
      'This computer is already connected to ' +
        origin +
        ' as another computer. Remove that one under Workspace → Computers, delete ' +
        path +
        ', then run this again with a new code.',
    )
  const pub = createPublicKey(identity.key).export({ format: 'jwk' }).x
  const result = await new OpenPassword(origin).request<{ id: string }>('/v1/hosts/enroll', {
    ticket,
    key: pub,
  })
  if (result.id !== id) throw Error('Broker returned an unexpected host ID')
  console.log('Computer connected:', id)
}
// The code and the link are kept with the key, so that a computer whose first output was lost shows them again.
type Pending = {
  origin: string
  key: string
  request_id: string
  poll_token: string
  expires_at: string
  code: string
  approve_url: string
}
// The fingerprint of this computer's own public key, computed here and never taken from the server: the owner compares
// it with the approval page, which shows the key the request holds. The same digest the server shows: sha256 of the raw
// Ed25519 key, first 16 hex digits in groups of four.
export const keyFingerprint = (key: string) =>
  createHash('sha256')
    .update(Buffer.from(key, 'base64url'))
    .digest('hex')
    .slice(0, 16)
    .replace(/(.{4})(?!$)/g, '$1 ')
const publicOf = (pem: string) => createPublicKey(pem).export({ format: 'jwk' }).x as string
function showRequest(p: Pending) {
  console.error(
    [
      'Ask the workspace owner to approve this computer. Open this link, signed in to OpenPassword:',
      '  ' + p.approve_url,
      'Check that the page shows the same code and key fingerprint:',
      '  Code: ' + p.code,
      '  Key fingerprint: ' + keyFingerprint(publicOf(p.key)),
      'Waiting for approval until ' +
        new Date(p.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) +
        '…',
    ].join('\n'),
  )
}
type Asked = {
  request_id: string
  code: string
  key_fingerprint: string
  approve_url: string
  poll_token: string
  expires_at: string
  interval_seconds: number
}
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
// Connecting without a code: this computer asks, prints a short code and a link, and waits while the owner opens the
// link, compares the code and the key fingerprint, and approves with a passkey. The key and the request are kept in a
// private file until then, so running the command again goes on waiting for the same request instead of making
// another; the identity file is written only once the owner has approved.
export async function requestConnection(origin: string, label: string, wait = delay) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = file(origin),
    pendingPath = path + '.pending'
  if (existsSync(path))
    throw Error(
      'This computer is already connected to ' +
        origin +
        '. To connect it again, remove it under Workspace → Computers, delete ' +
        path +
        ', then run this again.',
    )
  const client = new OpenPassword(origin)
  let pending: Pending | undefined
  if (existsSync(pendingPath)) {
    if ((statSync(pendingPath).mode & 0o077) !== 0)
      throw Error('Pending connection file must be private')
    pending = JSON.parse(readFileSync(pendingPath, 'utf8')) as Pending
    if (Date.parse(pending.expires_at) <= Date.now() || !pending.code || !pending.approve_url) {
      // Ended, or written without what it takes to show it again: ask anew.
      unlinkSync(pendingPath)
      pending = undefined
    } else {
      console.error('Still waiting for the owner to approve this computer.')
      showRequest(pending)
    }
  }
  let interval = 5
  if (!pending) {
    const { privateKey } = generateKeyPairSync('ed25519')
    const key = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
    const pub = publicOf(key)
    const asked = await client.request<Asked>('/v1/hosts/enrollments', { label, key: pub })
    // The server's fingerprint must be this key's: one for another key means the request does not hold this computer's
    // key, and the owner would be comparing against the wrong one.
    if (asked.key_fingerprint !== keyFingerprint(pub))
      throw Error('The server described a key other than this computer’s. Nothing was connected.')
    pending = {
      origin,
      key,
      request_id: asked.request_id,
      poll_token: asked.poll_token,
      expires_at: asked.expires_at,
      code: asked.code,
      approve_url: asked.approve_url,
    }
    writeFileSync(pendingPath, JSON.stringify(pending), { mode: 0o600, flag: 'wx', flush: true })
    interval = asked.interval_seconds
    showRequest(pending)
  }
  for (;;) {
    const status = await client.request<{ state: string; host_id?: string }>(
      '/v1/hosts/enrollments/' + pending.request_id + '/status',
      { poll_token: pending.poll_token },
    )
    if (status.state === 'approved' && status.host_id) {
      writeFileSync(path, JSON.stringify({ id: status.host_id, origin, key: pending.key }), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      })
      unlinkSync(pendingPath)
      console.log('Computer connected:', status.host_id)
      return status.host_id
    }
    if (status.state === 'denied') {
      unlinkSync(pendingPath)
      throw Error('The owner refused to connect this computer.')
    }
    if (status.state !== 'waiting') {
      unlinkSync(pendingPath)
      throw Error('No one approved this computer in time. Run the command again for a new code.')
    }
    await wait(interval * 1000)
  }
}
// Connecting by a fleet key, with no owner's act for this computer: it writes what it asks, the holder of the fleet key
// signs that, and the computer hands the signed statement in.
type FleetRequest = { label: string; key: string }
const fleetMessage = (origin: string, fleet: string, key: string, expires: number, label: string) =>
  ['OpenPassword.fleet.1', origin, fleet, key, String(expires), label].join('\n')
export function fleetRequest(origin: string, label: string): FleetRequest {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (existsSync(file(origin))) throw Error('This computer is already connected to ' + origin)
  const path = file(origin) + '.fleet'
  try {
    const { privateKey } = generateKeyPairSync('ed25519')
    writeFileSync(path, privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  if ((statSync(path).mode & 0o077) !== 0) throw Error('Pending connection file must be private')
  return { label, key: publicOf(readFileSync(path, 'utf8')) }
}
// Run where the fleet key is kept. It signs this one kind of statement and nothing else.
export function fleetSign(origin: string, fleet: string, pem: string, request: FleetRequest, minutes: number) {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw Error('--minutes is from 1 to 60')
  const key = createPrivateKey(pem)
  if (key.asymmetricKeyType !== 'ed25519') throw Error('The fleet key is an Ed25519 private key')
  const { label, key: host } = request
  if (typeof label !== 'string' || /[\x00-\x1f\x7f]/.test(label) || !/^[A-Za-z0-9_-]{43}$/.test(host))
    throw Error('That is not a fleet enrollment request')
  const expires = Date.now() + minutes * 60000
  const signature = sign(null, Buffer.from(fleetMessage(origin, fleet, host, expires, label)), key).toString('base64url')
  return { fleet, label, key: host, expires, signature }
}
export async function fleetEnroll(origin: string, statement: ReturnType<typeof fleetSign>) {
  const path = file(origin),
    pending = path + '.fleet'
  if (existsSync(path)) throw Error('This computer is already connected to ' + origin)
  if (!existsSync(pending)) throw Error('Run openpassword host fleet request first')
  const pem = readFileSync(pending, 'utf8')
  if (statement.key !== publicOf(pem)) throw Error('That statement is for another computer')
  const { id } = await new OpenPassword(origin).request<{ id: string }>('/v1/hosts/fleet-enroll', statement)
  writeFileSync(path, JSON.stringify({ id, origin, key: pem }), { mode: 0o600, flag: 'wx', flush: true })
  unlinkSync(pending)
  console.log('Computer connected:', id)
}
function readIdentity(origin: string) {
  const path = file(origin)
  if ((statSync(path).mode & 0o077) !== 0) throw Error('Host identity file must be private')
  const identity = JSON.parse(readFileSync(path, 'utf8')) as Identity
  if (identity.origin !== origin || !identity.id) throw Error('Host enrollment incomplete')
  return identity
}
export function serveHost(origin: string, socket: string) {
  const identity = readIdentity(origin)
  const key = createPrivateKey(identity.key)
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || !/^\/[a-f0-9]{64}$/.test(req.url || '')) {
      res.writeHead(400).end()
      return
    }
    const time = String(Date.now()),
      nonce = randomBytes(16).toString('base64url')
    const message = ['OpenPassword.host.1', identity.id, time, nonce, req.url!.slice(1)].join('.')
    const sig = sign(null, Buffer.from(message), key).toString('base64url')
    res.end([identity.id, time, nonce, sig].join('.'))
  })
  server.on('error', () => {
    console.error('Host bridge could not listen. Check the socket directory and existing bridge.')
    process.exitCode = 1
  })
  server.listen(socket, () => {
    chmodSync(socket, 0o660)
    console.error('Host bridge ready:', socket)
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => server.close())
}
export { hostProof as proof } from '@openpassword/client/host-proof'
