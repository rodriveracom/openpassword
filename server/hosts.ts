import { Refusal } from './refusal.ts'
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { digest, opaque } from './store.ts'

type Principal = { tenant: string; role: string }
// How long a computer's request to connect waits.
export const hostRequestMs = 600000

export function hosts(
  api: FastifyInstance,
  db: DatabaseSync,
  origin: string,
  session: (r: FastifyRequest) => Principal,
  event: (tenant: string, action: string, id: string) => void,
  initializePolicy: boolean,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS cli_hosts(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,label TEXT NOT NULL,ticket TEXT UNIQUE,expires INTEGER NOT NULL,pub TEXT,revoked INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS hosts_workspace ON cli_hosts(tenant);
    CREATE TABLE IF NOT EXISTS host_pairs(pair TEXT PRIMARY KEY REFERENCES pairs(id) ON DELETE CASCADE,host TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS host_grants(grant_id TEXT PRIMARY KEY,host TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS host_nonces(host TEXT,nonce TEXT,expires INTEGER,PRIMARY KEY(host,nonce));
    CREATE INDEX IF NOT EXISTS nonce_expiry ON host_nonces(expires);`)
  db.exec(
    'CREATE TABLE IF NOT EXISTS standalone_workspaces(tenant TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS host_policy(version INTEGER PRIMARY KEY)',
  )
  if (initializePolicy) {
    db.exec(`BEGIN IMMEDIATE;
      INSERT OR IGNORE INTO standalone_workspaces SELECT DISTINCT tenant FROM grants WHERE NOT EXISTS(SELECT 1 FROM host_policy);
      INSERT OR IGNORE INTO host_policy VALUES(1); COMMIT;`)
  }
  const initialized = !!db.prepare('SELECT 1 FROM host_policy').get()
  function deny(): never {
    throw new Refusal(403, 'Approved host required')
  }
  // A computer's key is compared as text, to find it again after it was removed, so it has one spelling: the last of its
  // 43 characters has two bits that decoding ignores.
  const canonical = (key: string) => Buffer.from(key, 'base64url').toString('base64url')
  const hostKey = z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .refine((key) => canonical(key) === key, 'Not a canonical base64url key')
  // Keys stored before that was required.
  for (const row of db.prepare('SELECT id,pub FROM cli_hosts WHERE pub IS NOT NULL').all())
    if (canonical(String(row.pub)) !== row.pub)
      db.prepare('UPDATE cli_hosts SET pub=? WHERE id=?').run(canonical(String(row.pub)), String(row.id))
  api.post('/admin/hosts', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') deny()
    const { label } = z.object({ label: z.string().trim().min(1).max(100) }).parse(r.body)
    const ticket = opaque(),
      id = randomUUID()
    db.prepare('INSERT INTO cli_hosts(id,tenant,label,ticket,expires) VALUES(?,?,?,?,?)').run(
      id,
      s.tenant,
      label,
      digest(ticket),
      Date.now() + 600000,
    )
    event(s.tenant, 'Host enrollment issued', id)
    return { id, ticket: id + '.' + ticket }
  })
  api.delete('/admin/hosts/:id', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') deny()
    const { id } = z.object({ id: z.string().uuid() }).parse(r.params)
    if (
      !db
        .prepare('UPDATE cli_hosts SET revoked=1,ticket=NULL WHERE id=? AND tenant=? AND revoked=0')
        .run(id, s.tenant).changes
    )
      deny()
    event(s.tenant, 'Host revoked', id)
    return { ok: true }
  })
  api.post('/v1/hosts/enroll', async (r) => {
    const b = z
      .object({
        ticket: z.string().regex(/^[a-f0-9-]{36}\.[\w-]{43}$/),
        key: hostKey,
      })
      .parse(r.body)
    const host = db
      .prepare(
        'UPDATE cli_hosts SET ticket=NULL,pub=? WHERE id=? AND ticket=? AND expires>? AND revoked=0 RETURNING id,tenant',
      )
      .get(b.key, b.ticket.slice(0, 36), digest(b.ticket.slice(37)), Date.now())
    if (!host) deny()
    event(String(host.tenant), 'Host connected', String(host.id))
    return { id: host.id }
  })

  // Connecting a computer without a ticket (release-056, Architect dacfb79b). The computer asks with its label and
  // key and prints a short code and a link; the owner opens the link signed in, compares the code and the key
  // fingerprint with the terminal, and approves with a passkey. The link carries a secret in its fragment (never sent
  // in a URL a server logs): only someone holding it sees or decides the request. Nothing ties a request to a
  // workspace before that approval, so no workspace sees another's waiting computers; the approval binds it to the
  // approver's workspace and creates the computer with the exact key the request was made with.
  db.exec(`CREATE TABLE IF NOT EXISTS host_requests(id TEXT PRIMARY KEY,label TEXT NOT NULL,pub TEXT NOT NULL,
    code TEXT NOT NULL,link TEXT NOT NULL,poll TEXT NOT NULL,source TEXT NOT NULL,expires INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'waiting',host TEXT,tenant TEXT);
    CREATE INDEX IF NOT EXISTS host_requests_waiting ON host_requests(state,expires);
    -- A request made by a computer that was removed names the workspace it was removed from, because it proved its old
    -- key. Only that workspace's owner sees it listed; every other request is reachable by its secret link alone.
    CREATE TABLE IF NOT EXISTS host_request_bindings(request TEXT PRIMARY KEY,tenant TEXT NOT NULL,replaces TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS host_request_bindings_tenant ON host_request_bindings(tenant);`)
  const perSource = 3,
    allWaiting = 200
  // Waiting requests are counted per network, not per address: an IPv4 /24 or an IPv6 /48, the smallest block one
  // party is commonly given. A few addresses in one place cannot then fill every slot, and the connection code, which
  // needs none, stays open to the owner whatever is waiting.
  const network = (ip: string) => {
    const bare = ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '')
    if (/^\d+\.\d+\.\d+\.\d+$/.test(bare)) return bare.split('.').slice(0, 3).join('.') + '.0/24'
    const [head, tail] = bare.split('%')[0].toLowerCase().split('::')
    const front = head ? head.split(':') : [],
      back = tail ? tail.split(':') : []
    const groups = [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back]
    return groups.slice(0, 3).map((g) => parseInt(g || '0', 16).toString(16)).join(':') + '::/48'
  }
  // Letters and digits a person cannot mistake for one another when comparing by eye.
  const codeAlphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  const shortCode = () =>
    Array.from(randomBytes(8), (b) => codeAlphabet[b % codeAlphabet.length])
      .join('')
      .replace(/^(.{4})/, '$1-')
  // The digest of the computer's public key, as `openpassword host connect` prints it.
  const keyFingerprint = (key: string) =>
    createHash('sha256')
      .update(Buffer.from(key, 'base64url'))
      .digest('hex')
      .slice(0, 16)
      .replace(/(.{4})(?!$)/g, '$1 ')
  const requestId = z.object({ id: z.string().uuid() })
  // By its secret link, or, for a request bound to the owner's workspace, by its id alone.
  function waitingRequest(id: string, link: string | undefined, tenant: string) {
    // A request bound to a workspace is decided only from that workspace, by its link as well as without it.
    const row = link
      ? db
          .prepare(
            "SELECT q.* FROM host_requests q WHERE q.id=? AND q.link=? AND q.state='waiting' AND q.expires>? AND NOT EXISTS(SELECT 1 FROM host_request_bindings b WHERE b.request=q.id AND b.tenant<>?)",
          )
          .get(id, digest(link), Date.now(), tenant)
      : db
          .prepare(
            "SELECT q.* FROM host_requests q JOIN host_request_bindings b ON b.request=q.id WHERE q.id=? AND b.tenant=? AND q.state='waiting' AND q.expires>?",
          )
          .get(id, tenant, Date.now())
    if (!row)
      throw new Refusal(
        404,
        'This request has ended or the link is not complete. Run the command again',
      )
    return row
  }
  api.post('/v1/hosts/enrollments', async (r) => {
    const b = z
      .object({ label: z.string().trim().min(1).max(100), key: hostKey })
      .strict()
      .parse(r.body)
    // A computer that was removed signs this request with its old key, which names the workspace to ask.
    const prior = r.headers['openpassword-host'] ? identity(r, true) : undefined
    const id = randomUUID(),
      code = shortCode(),
      link = opaque(),
      poll = opaque()
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(
        "UPDATE host_requests SET state='expired' WHERE state='waiting' AND expires<=?",
      ).run(Date.now())
      const count = (where: string, ...args: string[]) =>
        Number(
          db
            .prepare("SELECT COUNT(*) AS n FROM host_requests WHERE state='waiting'" + where)
            .get(...args)!.n,
        )
      if (count(' AND source=?', network(r.ip)) >= perSource || count('') >= allWaiting)
        throw new Refusal(
          429,
          'Too many computers are waiting for approval. Try again in a few minutes, or connect this one with a connection code from Settings → Computers',
        )
      db.prepare(
        'INSERT INTO host_requests(id,label,pub,code,link,poll,source,expires) VALUES(?,?,?,?,?,?,?,?)',
      ).run(id, b.label, b.key, code, digest(link), digest(poll), network(r.ip), Date.now() + hostRequestMs)
      if (prior?.revoked)
        db.prepare('INSERT INTO host_request_bindings VALUES(?,?,?)').run(id, String(prior.tenant), String(prior.id))
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    return {
      request_id: id,
      code,
      key_fingerprint: keyFingerprint(b.key),
      approve_url: origin + '/computers/approve/' + id + '#' + link,
      poll_token: poll,
      expires_at: new Date(Date.now() + hostRequestMs).toISOString(),
      interval_seconds: 5,
    }
  })
  api.post('/v1/hosts/enrollments/:id/status', async (r) => {
    const { id } = requestId.parse(r.params)
    const { poll_token } = z
      .object({ poll_token: z.string().regex(/^[\w-]{43}$/) })
      .strict()
      .parse(r.body)
    const row = db
      .prepare('SELECT state,expires,host FROM host_requests WHERE id=? AND poll=?')
      .get(id, digest(poll_token))
    if (!row) deny()
    const state =
      row.state === 'waiting' && Number(row.expires) <= Date.now() ? 'expired' : String(row.state)
    return state === 'approved' ? { state, host_id: row.host } : { state }
  })
  // The page the link opens: what the owner compares with the terminal. Seeing it changes nothing. A POST only so the
  // link's secret travels in the body, never in a URL or a header a proxy might log or drop.
  api.post('/admin/host-requests/:id/view', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') deny()
    const { id } = requestId.parse(r.params)
    const { link } = z
      .object({ link: z.string().regex(/^[\w-]{43}$/).optional() })
      .strict()
      .parse(r.body)
    const row = waitingRequest(id, link, s.tenant)
    return {
      id,
      label: row.label,
      code: row.code,
      key_fingerprint: keyFingerprint(String(row.pub)),
      expires_at: new Date(Number(row.expires)).toISOString(),
    }
  })
  const decision = z
    .object({
      link: z.string().regex(/^[\w-]{43}$/).optional(),
      shown_code: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
    })
    .strict()
  api.post('/admin/host-requests/:id/approve', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') deny()
    const { id } = requestId.parse(r.params)
    const b = decision.parse(r.body)
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = waitingRequest(id, b.link, s.tenant)
      if (row.code !== b.shown_code)
        throw new Refusal(409, 'This is not the request you were shown. Reload the page')
      // A request saved by an earlier version may hold another spelling of its key.
      const pub = canonical(String(row.pub))
      if (db.prepare('SELECT 1 FROM cli_hosts WHERE pub=? AND revoked=0').get(pub))
        throw new Refusal(409, 'A computer with this key is already connected')
      const host = randomUUID()
      db.prepare(
        'INSERT INTO cli_hosts(id,tenant,label,ticket,expires,pub) VALUES(?,?,?,NULL,?,?)',
      ).run(host, s.tenant, String(row.label), Date.now(), pub)
      db.prepare("UPDATE host_requests SET state='approved',host=?,tenant=? WHERE id=?").run(
        host,
        s.tenant,
        id,
      )
      event(s.tenant, 'Host connected', host)
      db.exec('COMMIT')
      return { state: 'approved', host_id: host }
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  })
  api.post('/admin/host-requests/:id/deny', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') deny()
    const { id } = requestId.parse(r.params)
    const b = decision.pick({ link: true }).strict().parse(r.body)
    waitingRequest(id, b.link, s.tenant)
    db.prepare(
      "UPDATE host_requests SET state='denied',tenant=? WHERE id=? AND state='waiting'",
    ).run(s.tenant, id)
    event(s.tenant, 'Computer connection refused', id)
    return { state: 'denied' }
  })
  // Connecting computers without an owner's act for each (Architect 662a09a2). The owner registers the public half of
  // a fleet key once, with a passkey, with an end date and a number of computers. Whoever holds the private half can
  // connect that many computers and can do nothing else with it: it signs one kind of statement, naming this server,
  // the computer's own key and its label. A computer so connected holds no grant and matches no standing rule, so every
  // key its agents ask for still waits for the owner.
  db.exec(`CREATE TABLE IF NOT EXISTS fleet_keys(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,label TEXT NOT NULL,pub TEXT NOT NULL UNIQUE,
      computers INTEGER NOT NULL,expires INTEGER NOT NULL,created INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS fleet_hosts(host TEXT PRIMARY KEY,fleet TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS fleet_hosts_key ON fleet_hosts(fleet);`)
  const statementLife = 3600000
  const owner = (r: FastifyRequest) => {
    const s = session(r)
    if (s.role !== 'owner') deny()
    return s
  }
  const enrolledBy = (fleet: string) =>
    Number(db.prepare('SELECT COUNT(*) AS n FROM fleet_hosts WHERE fleet=?').get(fleet)!.n)
  api.get('/admin/fleet-keys', async (r) => {
    const s = owner(r)
    return db
      .prepare('SELECT * FROM fleet_keys WHERE tenant=? ORDER BY created DESC')
      .all(s.tenant)
      .map((k) => ({
        id: String(k.id),
        label: String(k.label),
        key_fingerprint: keyFingerprint(String(k.pub)),
        computers: Number(k.computers),
        expires_at: new Date(Number(k.expires)).toISOString(),
        revoked: !!k.revoked,
        enrolled: db
          .prepare(
            'SELECT h.id,h.label,h.revoked FROM fleet_hosts f JOIN cli_hosts h ON h.id=f.host WHERE f.fleet=? ORDER BY h.rowid',
          )
          .all(String(k.id))
          .map((h) => ({ id: String(h.id), label: String(h.label), revoked: !!h.revoked })),
      }))
  })
  api.post('/admin/fleet-keys', async (r) => {
    const s = owner(r)
    const b = z
      .object({
        label: z.string().trim().min(1).max(100),
        key: hostKey,
        computers: z.number().int().min(1).max(50),
        days: z.number().int().min(1).max(365),
      })
      .strict()
      .parse(r.body)
    // A key is registered once: a revoked one cannot be brought back.
    if (db.prepare('SELECT 1 FROM fleet_keys WHERE pub=?').get(b.key))
      throw new Refusal(409, 'This key has been registered before. Make a new one')
    const id = randomUUID(),
      now = Date.now()
    db.prepare('INSERT INTO fleet_keys(id,tenant,label,pub,computers,expires,created) VALUES(?,?,?,?,?,?,?)').run(
      id,
      s.tenant,
      b.label,
      b.key,
      b.computers,
      now + b.days * 86400000,
      now,
    )
    event(s.tenant, 'Fleet enrollment key added', id)
    return { id, key_fingerprint: keyFingerprint(b.key) }
  })
  // Revoking stops new enrollments. With `computers`, what the key connected is removed too.
  api.delete('/admin/fleet-keys/:id', async (r) => {
    const s = owner(r)
    const { id } = requestId.parse(r.params)
    const { computers } = z.object({ computers: z.enum(['true', 'false']).optional() }).strict().parse(r.query)
    db.exec('BEGIN IMMEDIATE')
    try {
      if (!db.prepare('UPDATE fleet_keys SET revoked=1 WHERE id=? AND tenant=?').run(id, s.tenant).changes)
        throw new Refusal(404, 'No such fleet key')
      event(s.tenant, 'Fleet enrollment key revoked', id)
      if (computers === 'true')
        for (const h of db
          .prepare(
            'SELECT h.id FROM fleet_hosts f JOIN cli_hosts h ON h.id=f.host WHERE f.fleet=? AND h.tenant=? AND h.revoked=0',
          )
          .all(id, s.tenant)) {
          db.prepare('UPDATE cli_hosts SET revoked=1 WHERE id=?').run(String(h.id))
          event(s.tenant, 'Host revoked', String(h.id))
        }
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    return { ok: true }
  })
  api.post('/v1/hosts/fleet-enroll', async (r) => {
    const b = z
      .object({
        fleet: z.string().uuid(),
        label: z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\x7f]+$/),
        key: hostKey,
        expires: z.number().int().positive(),
        signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
      })
      .strict()
      .parse(r.body)
    const fleet = db.prepare('SELECT * FROM fleet_keys WHERE id=?').get(b.fleet) ?? deny()
    const signed = ['OpenPassword.fleet.1', origin, b.fleet, b.key, String(b.expires), b.label].join('\n')
    if (
      !verify(
        null,
        Buffer.from(signed),
        createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: String(fleet.pub) } }),
        Buffer.from(b.signature, 'base64url'),
      )
    )
      deny()
    const tenant = String(fleet.tenant)
    // Past here the holder of the key is asking, so a refusal is on the record.
    const refuse = (status: number, why: string): never => {
      event(tenant, 'Fleet enrollment refused: ' + why, b.fleet)
      throw new Refusal(status, why)
    }
    if (fleet.revoked || Number(fleet.expires) <= Date.now()) refuse(403, 'This fleet key is revoked or has ended')
    if (b.expires <= Date.now() || b.expires > Date.now() + statementLife)
      refuse(403, 'The statement has ended, or is for longer than an hour')
    if (db.prepare('SELECT paused FROM stops WHERE tenant=?').get(tenant)?.paused)
      refuse(423, 'Workspace dispatch paused')
    const known = db
      .prepare(
        'SELECT h.id,h.revoked,f.fleet FROM cli_hosts h LEFT JOIN fleet_hosts f ON f.host=h.id WHERE h.pub=? ORDER BY h.revoked',
      )
      .get(b.key)
    if (known) {
      // The same computer asking again, its first answer lost. A removed computer's key is never connected again.
      if (!known.revoked && known.fleet === b.fleet) return { id: String(known.id) }
      refuse(409, 'A computer with this key is or was connected')
    }
    if (enrolledBy(b.fleet) >= Number(fleet.computers))
      refuse(409, 'This fleet key has connected all the computers it may')
    const host = randomUUID()
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('INSERT INTO cli_hosts(id,tenant,label,ticket,expires,pub) VALUES(?,?,?,NULL,?,?)').run(
        host,
        tenant,
        b.label,
        Date.now(),
        b.key,
      )
      db.prepare('INSERT INTO fleet_hosts VALUES(?,?)').run(host, b.fleet)
      event(tenant, 'Computer connected by a fleet key', host)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    return { id: host }
  })
  const verified = new WeakMap<FastifyRequest, string>()
  // Bounded work per authenticated request. Preserve the exact durable uniqueness constraint.
  const prune = db.prepare(`DELETE FROM host_nonces WHERE rowid IN
    (SELECT rowid FROM host_nonces WHERE expires < ? ORDER BY expires LIMIT 64)`)
  const claim = db.prepare('INSERT OR IGNORE INTO host_nonces VALUES(?,?,?)')
  let cleanup = 0
  function identity(r: FastifyRequest, removedOk = false) {
    const proof = r.headers['openpassword-host']
    if (!proof) return undefined
    if (typeof proof !== 'string' || proof.length > 300) deny()
    const [id, time, nonce, sig, ...rest] = proof.split('.')
    const row = db
      .prepare(
        'SELECT id,label,pub,tenant,revoked FROM cli_hosts WHERE id=? AND pub IS NOT NULL',
      )
      .get(id)
    if (!row) deny()
    if (verified.get(r) === id && (!row.revoked || removedOk)) return row
    if (
      rest.length ||
      !/^\d{13}$/.test(time) ||
      Math.abs(Date.now() - Number(time)) > 60000 ||
      !/^[\w-]{22}$/.test(nonce) ||
      !/^[\w-]{86}$/.test(sig)
    )
      deny()
    const body =
      r.body === undefined ? '' : Buffer.isBuffer(r.body) ? r.body : JSON.stringify(r.body)
    const fingerprint = digest(
      JSON.stringify([
        origin,
        r.method,
        r.url,
        digest(r.headers.authorization || ''),
        digest(body),
      ]),
    )
    const key = createPublicKey({
      format: 'jwk',
      key: { kty: 'OKP', crv: 'Ed25519', x: String(row.pub) },
    })
    if (
      !verify(
        null,
        Buffer.from(['OpenPassword.host.1', id, time, nonce, fingerprint].join('.')),
        key,
        Buffer.from(sig, 'base64url'),
      )
    )
      deny()
    // Said only after the signature is verified, so a stranger cannot learn which computer ids were once enrolled.
    if (row.revoked && !removedOk)
      throw new Refusal(
        403,
        'This computer was removed from the workspace. Reconnect it with: openpassword host reconnect',
        'host_removed',
      )
    const now = Date.now()
    if (Math.abs(now - Number(time)) > 60000) deny()
    if (now >= cleanup) {
      cleanup = prune.run(now).changes === 64 ? 0 : now + 30000
    }
    if (!claim.run(id, nonce, Number(time) + 60001).changes) deny()
    verified.set(r, id)
    return row
  }
  // The address this server is configured for, said to anyone who asks, at whatever name they reached it. A computer
  // following the server to a new address asks at the old one, which it already trusts.
  api.get('/v1/origin', async () => ({ origin }))
  api.get('/v1/hosts/self', async (r) => {
    const host = identity(r)
    if (!host) deny()
    return { host_id: host.id, label: host.label, workspace: host.tenant }
  })
  function bound(r: FastifyRequest, grant: string, tenant: string) {
    const link = db.prepare('SELECT host FROM host_grants WHERE grant_id=?').get(grant)
    if (link && identity(r)?.id !== link.host) deny()
    if (!link && (managed(tenant) || r.headers['openpassword-host'])) deny()
  }
  function managed(t: string) {
    if (initialized && !db.prepare('SELECT 1 FROM standalone_workspaces WHERE tenant=?').get(t))
      return true
    return !!db.prepare('SELECT 1 FROM cli_hosts WHERE tenant=? AND pub IS NOT NULL LIMIT 1').get(t)
  }
  // Whether any workspace here still takes a bare pairing code, the opposite of managed() for at least one. A code
  // belongs to no workspace until it is approved, so when none takes one, handing an agent a code is a dead end.
  function codesAccepted() {
    const withoutHost =
      'NOT EXISTS(SELECT 1 FROM cli_hosts h WHERE h.tenant=w AND h.pub IS NOT NULL)'
    return initialized
      ? !!db
          .prepare(
            `SELECT 1 FROM (SELECT tenant AS w FROM standalone_workspaces) WHERE ${withoutHost} LIMIT 1`,
          )
          .get()
      : !!db
          .prepare(`SELECT 1 FROM (SELECT id AS w FROM workspaces) WHERE ${withoutHost} LIMIT 1`)
          .get()
  }
  // The computers this workspace removed that are asking again, for its owner's Approvals. Nothing else is listed: a new
  // computer is found by its secret link.
  function returning(tenant: string) {
    return db
      .prepare(
        `SELECT q.id,q.label,q.code,q.expires,h.label AS replaces FROM host_requests q
         JOIN host_request_bindings b ON b.request=q.id JOIN cli_hosts h ON h.id=b.replaces
         WHERE b.tenant=? AND q.state='waiting' AND q.expires>? ORDER BY q.rowid`,
      )
      .all(tenant, Date.now())
  }
  return { identity, bound, managed, codesAccepted, returning }
}
