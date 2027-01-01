import { createServer } from 'node:http'
import { connect } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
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
  lstatSync,
  unlinkSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { OpenPassword } from '@openpassword/client'
import { personalPlace, stateDir } from '@openpassword/client/paths'
import { hostProof } from '@openpassword/client/host-proof'

const hash = (x: string | Uint8Array) => createHash('sha256').update(x).digest('hex')
type Identity = { origin: string; id: string; key: string }
const home =
  process.env.OPENPASSWORD_HOST_HOME ||
  stateDir('openpassword-host', personalPlace('hosts', homedir()), process.env, [], {
    // An identity file, against what a request that has ended leaves behind. One still waiting is state: `host connect`
    // for its server must find it, so two places are then refused rather than chosen between.
    active: /^[a-f0-9]{64}\.json$/,
    leftover: endedRequest,
  })
// Whether a file is a request past its end, or the lock beside one. A request that cannot be read is not.
function endedRequest(path: string): boolean {
  if (/[a-f0-9]{64}\.json\.lock$/.test(path)) return true
  if (!/[a-f0-9]{64}\.json\.pending$/.test(path)) return false
  try {
    return Date.parse((JSON.parse(readFileSync(path, 'utf8')) as { expires_at: string }).expires_at) <= Date.now()
  } catch {
    return false
  }
}
const file = (origin: string) => join(home, hash(origin) + '.json')
export async function enroll(origin: string, ticket: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (!/^[a-f0-9-]{36}\.[\w-]{43}$/.test(ticket))
    throw Error('That is not a connection code. Copy it from Settings → Computers.')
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
        ' as another computer. Remove that one under Settings → Computers, delete ' +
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
type Signer = (at: string, method: string, route: string, authorization: string, body: unknown) => Promise<Record<string, string>>
// `returning` is a computer the workspace removed, asking again: it signs the request with its old key, and keeps that
// identity in place until the new one is approved, so a failed or expired attempt can be run again and still reaches the
// workspace it was removed from.
type Returning = { sign: Signer; aside: string; oldId: string }
// The re-read, replacement and clean-up of an identity happen in one critical section per identity file, across processes:
// the system grants the lock to one process at a time and takes it back however that process ends. A waiter that is
// refused the lock for a long time stops rather than guess.
function holdIdentity(path: string) {
  const lock = new DatabaseSync(path + '.lock', { timeout: 20000 })
  lock.exec('BEGIN EXCLUSIVE')
  return () => {
    try {
      lock.close()
    } catch {
      // Already closed.
    }
  }
}
// Takes away the pending request this run was waiting on, and only that one: another command may have replaced the file
// with a newer request since, and its key and poll token are not this run's to discard. Done under the identity lock, so
// the file cannot change between the comparison and the removal.
function clearPending(path: string, pendingPath: string, requestId: string) {
  const release = holdIdentity(path)
  try {
    const now = JSON.parse(readFileSync(pendingPath, 'utf8')) as Pending
    if (now.request_id === requestId) rmSync(pendingPath, { force: true })
  } catch {
    // Already gone, or not readable: nothing of this run's to remove.
  } finally {
    release()
  }
}
export async function requestConnection(origin: string, label: string, wait = delay, returning?: Returning) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = file(origin),
    pendingPath = path + '.pending'
  if (existsSync(path) && !returning)
    throw Error(
      'This computer is already connected to ' +
        origin +
        '. To connect it again, remove it under Settings → Computers, delete ' +
        path +
        ', then run this again.',
    )
  // A computer that was removed signs its request with its old key, which lets the workspace it was removed from list it.
  const client = new OpenPassword(origin, undefined, returning?.sign)
  let pending: Pending | undefined
  if (existsSync(pendingPath)) {
    if ((statSync(pendingPath).mode & 0o077) !== 0)
      throw Error('Pending connection file must be private')
    pending = JSON.parse(readFileSync(pendingPath, 'utf8')) as Pending
    if (Date.parse(pending.expires_at) <= Date.now() || !pending.code || !pending.approve_url) {
      // Ended, or written without what it takes to show it again: ask anew.
      clearPending(path, pendingPath, pending.request_id)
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
      const release = holdIdentity(path)
      // Under the lock already: only this run's own request is removed.
      const clearOwn = () => {
        try {
          if ((JSON.parse(readFileSync(pendingPath, 'utf8')) as Pending).request_id === pending!.request_id) rmSync(pendingPath, { force: true })
        } catch {
          // Already gone.
        }
      }
      try {
        if (existsSync(path)) {
          // Two commands can wait on one request. Whichever finishes second finds the first one's identity in place and
          // must not set it aside: only the identity this run started from is replaced.
          const current = (JSON.parse(readFileSync(path, 'utf8')) as Identity).id
          if (current === status.host_id) {
            clearOwn()
            console.log('Computer connected:', status.host_id)
            return status.host_id
          }
          if (!returning || current !== returning.oldId)
            throw Error('This computer’s identity changed while it waited. Run openpassword host reconnect again.')
          renameSync(path, returning.aside)
        }
        writeFileSync(path, JSON.stringify({ id: status.host_id, origin, key: pending.key }), {
          mode: 0o600,
          flag: 'wx',
          flush: true,
        })
        clearOwn()
        console.log('Computer connected:', status.host_id)
        return status.host_id
      } finally {
        release()
      }
    }
    if (status.state === 'denied') {
      clearPending(path, pendingPath, pending.request_id)
      throw Error('The owner refused to connect this computer.')
    }
    if (status.state !== 'waiting') {
      clearPending(path, pendingPath, pending.request_id)
      throw Error('No one approved this computer in time. Run the command again for a new code.')
    }
    await wait(interval * 1000)
  }
}
// Signs a request with the identity file itself, for a command run by the account that holds it.
function identitySigner(identity: Identity): Signer {
  const key = createPrivateKey(identity.key)
  return async (at: string, method: string, route: string, authorization: string, body: unknown) => {
    const time = String(Date.now()),
      nonce = randomBytes(16).toString('base64url')
    const text = body === undefined ? '' : String(body)
    const fingerprint = hash(JSON.stringify([at, method, route, hash(authorization), hash(text)]))
    const sig = sign(null, Buffer.from(['OpenPassword.host.1', identity.id, time, nonce, fingerprint].join('.')), key)
    return { 'OpenPassword-Host': [identity.id, time, nonce, sig.toString('base64url')].join('.') }
  }
}
// Whether the server still knows this computer. It signs through the bridge when one is named, and otherwise with the
// identity file, so a shell without the bridge's setting is not told that a connected computer is unapproved.
export async function hostStatus(origin: string) {
  const bridged = !!process.env.OPENPASSWORD_HOST_SOCKET
  if (!bridged && !existsSync(file(origin)))
    throw Error(
      'No identity for ' +
        origin +
        ' is kept here. Set OPENPASSWORD_BROKER to the server this computer connected to, or OPENPASSWORD_HOST_SOCKET ' +
        'to its bridge. To connect this computer, run openpassword host connect.',
    )
  const signer = bridged ? hostProof : identitySigner(readIdentity(origin))
  return new OpenPassword(origin, undefined, signer).request<{ host_id: string; label: string; workspace: string }>(
    '/v1/hosts/self',
  )
}
// One command for a computer the server no longer knows. It asks the server, signed with its own key, whether it is
// still connected. Only when the server says it was removed is the old identity set aside (kept, never deleted) and a
// new request made, which the owner approves from Approvals as for any new computer.
export async function reconnect(origin: string, label: string, wait = delay) {
  const path = file(origin)
  if (!existsSync(path)) return requestConnection(origin, label, wait)
  const identity = readIdentity(origin),
    signer = identitySigner(identity)
  try {
    await new OpenPassword(origin, undefined, signer).request('/v1/hosts/self')
  } catch (e) {
    if ((e as { code?: string }).code !== 'host_removed') throw e
    const aside = path + '.removed-' + Date.now()
    console.error('This computer was removed from the workspace. Its old identity is kept until the new one is approved, then set aside at ' + aside + '.')
    console.error('The owner will see this request under Access → Approvals as well as at the link below.')
    return requestConnection(origin, label, wait, { sign: signer, aside, oldId: identity.id })
  }
  console.log('This computer is still connected to ' + origin + '. Nothing to reconnect.')
}
// The server answers at a new address. The computer's identity is filed under the address but not tied to it by the
// server, so it is re-filed. Tokens follow it, so the new address has to be vouched for by the old one, which this
// computer already trusts; only the operator can say that the old name no longer answers. Then the new address has to
// know the computer. The old file is set aside, not deleted. Returns false when there was no file left to move.
export async function moveHost(from: string, to: string, oldGone = false) {
  if (!oldGone) {
    const said = await new OpenPassword(from).request<{ origin?: string }>('/v1/origin').catch((e: Error) => {
      throw Error(
        from + ' did not say where the server is now (' + e.message + '). Nothing was moved. If that name no longer ' +
          'answers and you know ' + to + ' is the same server, add --old-address-gone.',
      )
    })
    if (said.origin !== to) throw Error(from + ' says the server is at ' + said.origin + ', not ' + to + '. Nothing was moved.')
  }
  const old = file(from),
    path = file(to)
  // Through a bridge, or on a computer already moved, there is no file of the old address: the signer in use has to be
  // known at the new one all the same, before any token follows it there.
  if (!existsSync(old)) {
    await hostStatus(to)
    return false
  }
  const identity = readIdentity(from)
  const self = await new OpenPassword(to, undefined, identitySigner(identity)).request<{ host_id?: string }>('/v1/hosts/self')
  if (self.host_id !== identity.id) throw Error(to + ' did not answer as the server that knows this computer. Nothing was moved.')
  if (existsSync(path)) {
    if (readIdentity(to).id !== identity.id) throw Error('This computer already has another identity for ' + to + '. Nothing was moved.')
  } else writeFileSync(path, JSON.stringify({ id: identity.id, origin: to, key: identity.key }), { mode: 0o600, flag: 'wx', flush: true })
  renameSync(old, old + '.moved-' + Date.now())
  return true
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
  const failed = (code?: string) => {
    if (code && /^E[A-Z_]{2,24}$/.test(code)) console.error(code)
    console.error('Host bridge could not listen. Check the socket directory and existing bridge.')
    process.exitCode = 1
  }
  // One bridge serves a socket: each holds this lock for as long as it runs, and the system releases it however the
  // process ends. So only one at a time can decide that a socket was left behind, and remove it.
  let lock: DatabaseSync
  try {
    lock = new DatabaseSync(socket + '.lock')
    lock.exec('BEGIN EXCLUSIVE')
  } catch {
    return failed()
  }
  // Never released sooner: closing the server does not end a recovery that is still being decided.
  process.on('exit', () => lock.close())
  let stopping = false
  // A bridge that was killed, or a computer that lost power, leaves its socket behind. One that refuses connections has
  // nobody listening and is removed, once; anything else at that path stays.
  let cleared = false
  server.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code !== 'EADDRINUSE' || cleared) return failed(e.code)
    const probe = connect(socket, () => {
      probe.destroy()
      failed()
    })
    probe.on('error', (refused: NodeJS.ErrnoException) => {
      // Told to stop while asking: the socket is left for the next start to judge.
      if (stopping) return
      try {
        if (refused.code !== 'ENOENT') {
          if (refused.code !== 'ECONNREFUSED' || !lstatSync(socket).isSocket()) return failed()
          unlinkSync(socket)
        }
      } catch (error) {
        // Gone meanwhile is what was wanted; anything else is a bridge that cannot start.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return failed()
      }
      cleared = true
      server.listen(socket)
    })
  })
  server.on('listening', () => {
    chmodSync(socket, 0o660)
    console.error('Host bridge ready:', socket)
  })
  server.listen(socket)
  // A cleaner of temporary folders can delete the socket under a running bridge, which then listens where no client can
  // reach it. It listens again at the path. Only a missing path is acted on: whatever else is there stays.
  const watch = setInterval(() => {
    if (!server.listening) return
    try {
      lstatSync(socket)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
      console.error('Host bridge socket was removed; listening again.')
      server.close(() => {
        if (!stopping) server.listen(socket)
      })
      server.closeAllConnections()
    }
  }, 2000)
  watch.unref()
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => {
      stopping = true
      clearInterval(watch)
      server.close()
    })
}
export { hostProof as proof }
