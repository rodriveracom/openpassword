import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'

// Synthetic key only.
const key = 'example-revealed-key-0123456789abcdef'
const op = 'stored_secret.reveal'
const origin = 'http://localhost:3000'
const sha = (v: string) => createHash('sha256').update(v).digest('hex')

// Fails when the key (or its fingerprint-less encodings) appears: used on every view the owner is shown.
function assertKeyAbsent(text: string, where: string) {
  for (const form of [key, Buffer.from(key).toString('base64'), Buffer.from(key).toString('hex'), encodeURIComponent(key)])
    assert.ok(!text.includes(form), where + ' shows the key')
}
test('the check that a view hides the key does fail when the key is shown', () => {
  assert.doesNotThrow(() => assertKeyAbsent('{"connection":"Supabase key"}', 'a view'))
  for (const leaky of [key, Buffer.from(key).toString('base64'), Buffer.from(key).toString('hex'), encodeURIComponent(key)])
    assert.throws(() => assertKeyAbsent('{"preview":{"secret":"' + leaky + '"}}', 'a view'), /shows the key/)
})

async function broker(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'op-reveal-'))
  const api = service(dir, origin)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const answers: string[] = []
  const made = authenticator('example-credential')
  let enrolled = false
  const send = async (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    headers: Record<string, string> = {},
  ) => {
    let res = await api.inject({ method, url, payload, headers })
    if (res.statusCode === 428 && enrolled) {
      const { id, options } = res.json().approval
      const proof = await api.inject({
        method: 'POST',
        url: '/profile/passkeys/approve',
        payload: { id, response: made.assert(options.challenge) },
        headers: { cookie: headers.cookie ?? '' },
      })
      assert.equal(proof.statusCode, 200, proof.body)
      res = await api.inject({
        method,
        url,
        payload,
        headers: { ...headers, 'openpassword-approval': String(proof.json().proof) },
      })
    }
    answers.push(res.body)
    return res
  }
  const login = await send('POST', '/admin/login', {
    token: readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.token'))!), 'utf8'),
  })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const connection = (
    await send(
      'POST',
      '/admin/connections',
      { provider: 'stored_secret', label: 'Supabase key', external_identity: 'supabase-1', secret: key },
      h,
    )
  ).json().connection_id as string
  const enroll = () => {
    const db = new DatabaseSync(join(dir, 'vault.sqlite'))
    db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(made.id, 'owner', 'handle', made.cose, 0, 'fixture')
    db.close()
    enrolled = true
  }
  // A computer that holds its own key: enrolled straight into the vault, as an approved request would leave it.
  const pair = generateKeyPairSync('ed25519')
  const x = String(pair.publicKey.export({ format: 'jwk' }).x)
  const hostId = 'host-' + randomBytes(4).toString('hex')
  const toBind: string[] = []
  // The computer is enrolled after the grants exist: a workspace with a computer refuses a grant without one.
  const bindAll = () => {
    if (!toBind.length) return
    const row = new DatabaseSync(join(dir, 'vault.sqlite'))
      .prepare('SELECT tenant FROM connections WHERE id=?')
      .get(connection) as { tenant: string }
    dbRun('INSERT OR IGNORE INTO cli_hosts VALUES(?,?,?,NULL,?,?,0)', hostId, row.tenant, 'App server', Date.now() + 1e9, x)
    for (const id of toBind.splice(0)) dbRun('INSERT INTO host_grants VALUES(?,?)', id, hostId)
  }
  const dbRun = (sql: string, ...args: (string | number)[]) => {
    const db = new DatabaseSync(join(dir, 'vault.sqlite'))
    db.prepare(sql).run(...args)
    db.close()
  }
  const grantFor = async (operations: string[], bind: boolean, draft_limit?: number) => {
    const res = await send(
      'POST',
      '/admin/grants',
      { label: 'App', connection_id: connection, operations, hours: 1, ...(draft_limit ? { draft_limit } : {}) },
      h,
    )
    if (res.statusCode !== 200) return { res }
    const g = res.json()
    if (bind) toBind.push(String(g.device_id))
    return { res, id: String(g.device_id), token: String(g.access_token) }
  }
  // The call, signed as the computer would sign it over the exact body, once per request.
  const reveal = async (token: string, idempotency_key: string, proved = true, args: object = {}) => {
    bindAll()
    const url = '/v1/operations/' + op + ':invoke'
    const payload = { connection_id: connection, operation_id: op, arguments: args, idempotency_key }
    const authorization = 'Bearer ' + token
    const headers: Record<string, string> = { 'openpassword-protocol-version': '1', authorization }
    if (proved) {
      const time = String(Date.now()),
        nonce = randomBytes(16).toString('base64url'),
        fingerprint = sha(JSON.stringify([origin, 'POST', url, sha(authorization), sha(JSON.stringify(payload))]))
      const sig = sign(
        null,
        Buffer.from(['OpenPassword.host.1', hostId, time, nonce, fingerprint].join('.')),
        pair.privateKey,
      ).toString('base64url')
      headers['openpassword-host'] = [hostId, time, nonce, sig].join('.')
    }
    return api.inject({ method: 'POST', url, payload, headers })
  }
  const allow = () => send('PUT', '/admin/connections/' + connection + '/reveal', { allowed: true }, h)
  const revision = async () =>
    (await send('GET', '/admin/workspace', undefined, h)).json().connections.find(
      (c: { id: string }) => c.id === connection,
    ).revision as number
  return { api, send, h, connection, enroll, grantFor, reveal, allow, revision, answers, dir, dbRun, hostId }
}

test('a reveal is refused unless the grant is bound to an enrolled computer and the owner allowed it', async (t) => {
  const b = await broker(t)
  const unbound = await b.grantFor([op], false)
  const bound = await b.grantFor([op], true)
  assert.equal(bound.res.statusCode, 200, bound.res.body)
  b.enroll()
  await b.allow()
  // Not bound to a computer: refused even though the owner allowed it (and no computer is needed to ask).
  const a = await b.reveal(unbound.token!, 'unbound', false)
  assert.equal(a.statusCode, 403, a.body)
  assert.doesNotMatch(a.body, new RegExp(key))
  // Bound, but the request carries no proof from that computer.
  assert.equal((await b.reveal(bound.token!, 'no-proof', false)).statusCode, 403)
  // Permission off: refused before any approval is asked for.
  await b.send('DELETE', '/admin/connections/' + b.connection + '/reveal', undefined, b.h)
  const off = await b.reveal(bound.token!, 'off')
  assert.equal(off.statusCode, 409, off.body)
  assert.doesNotMatch(off.body, new RegExp(key))
  // A revoked computer is refused.
  await b.allow()
  b.dbRun('UPDATE cli_hosts SET revoked=1 WHERE id=?', b.hostId)
  assert.ok([401, 403].includes((await b.reveal(bound.token!, 'revoked')).statusCode))
})

test('a grant may not name both a reveal and a call', async (t) => {
  const b = await broker(t)
  const both = await b.grantFor([op, 'stored_secret.call'], false)
  assert.equal(both.res.statusCode, 422, both.res.body)
})

test('an approved reveal answers the key once, with no-store; a repeat answers the fingerprint only', async (t) => {
  const b = await broker(t)
  const g = await b.grantFor([op], true)
  b.enroll()
  assert.equal((await b.allow()).statusCode, 200)
  const first = await b.reveal(g.token!, 'once')
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().status, 'approval_required')
  assert.doesNotMatch(first.body, new RegExp(key))
  // The owner sees which key goes to which computer, never the key.
  // Pending approvals are listed, decoded, in the workspace view: that is what the owner's page renders.
  const workspace = await b.send('GET', '/admin/workspace', undefined, b.h)
  assert.equal(workspace.statusCode, 200, workspace.body)
  const pending = workspace.json().approvals.find((x: { id: string }) => x.id === first.json().execution_id)
  assert.ok(pending, 'the reveal is waiting in the owner\'s view')
  assert.deepEqual(pending.preview, { schema: 'stored-secret-reveal/1', connection: 'Supabase key', host: 'App server' })
  assertKeyAbsent(workspace.body, 'the workspace view')
  assert.equal((await b.send('POST', '/admin/approvals/' + first.json().execution_id, { approve: true }, b.h)).statusCode, 200)
  const revision = await b.revision()
  const done = await b.reveal(g.token!, 'once')
  assert.equal(done.statusCode, 200, done.body)
  assert.equal(done.headers['cache-control'], 'no-store')
  const out = done.json()
  assert.equal(out.status, 'confirmed')
  assert.equal(out.result.secret, key)
  assert.equal(out.result.fingerprint, sha(key).slice(0, 12))
  assert.equal(await b.revision(), revision)
  // The same key asked again is answered from the record: the fingerprint, never the key.
  const again = await b.reveal(g.token!, 'once')
  assert.equal(again.statusCode, 200, again.body)
  assert.doesNotMatch(again.body, new RegExp(key))
  assert.equal(again.json().result.fingerprint, sha(key).slice(0, 12))
  // The key is in no other answer the broker gave, and in no run or event it stored.
  for (const body of b.answers) assert.doesNotMatch(body, new RegExp(key))
  const db = new DatabaseSync(join(b.dir, 'vault.sqlite'))
  for (const table of ['runs', 'events']) {
    const text = JSON.stringify(db.prepare('SELECT * FROM ' + table).all())
    assert.doesNotMatch(text, new RegExp(key), table)
  }
  db.close()
})

test('a reveal allowance is off unless the owner sets it on the grant; within it reveals go out unasked and are events', async (t) => {
  const b = await broker(t)
  // No allowance by default: the first reveal waits.
  const plain = await b.grantFor([op], true)
  const limited = await b.grantFor([op], true, 2)
  assert.equal(limited.res.statusCode, 200, limited.res.body)
  b.enroll()
  assert.equal((await b.allow()).statusCode, 200)
  assert.equal((await b.reveal(plain.token!, 'p1')).json().status, 'approval_required')
  // Two a day without asking, each answering the key and each an event; the third waits.
  const one = await b.reveal(limited.token!, 'l1')
  assert.equal(one.json().status, 'confirmed', one.body)
  assert.equal(one.json().result.secret, key)
  assert.equal(one.headers['cache-control'], 'no-store')
  assert.equal((await b.reveal(limited.token!, 'l2')).json().result.secret, key)
  assert.equal((await b.reveal(limited.token!, 'l3')).json().status, 'approval_required')
  const db = new DatabaseSync(join(b.dir, 'vault.sqlite'))
  const events = JSON.stringify(db.prepare('SELECT * FROM events').all())
  db.close()
  assert.equal((events.match(/Reveal sent without asking/g) ?? []).length, 2)
  assert.doesNotMatch(events, new RegExp(key))
  // An allowance on a grant that does not reveal is refused.
  const other = await b.send('POST', '/admin/grants', { label: 'x', connection_id: b.connection, operations: ['stored_secret.call'], hours: 1, draft_limit: 3 }, b.h)
  assert.equal(other.statusCode, 403, other.body)
})

test('a reveal takes no arguments', async (t) => {
  const b = await broker(t)
  const g = await b.grantFor([op], true)
  b.enroll()
  assert.equal((await b.allow()).statusCode, 200)
  const refused = await b.reveal(g.token!, 'with-args', true, { reason: 'please' })
  assert.equal(refused.statusCode, 422, refused.body)
  // Nothing was asked of the owner for it.
  const db = new DatabaseSync(join(b.dir, 'vault.sqlite'))
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM runs WHERE op='stored_secret.reveal'").get() as { n: number }).n, 0)
  db.close()
})

test('a link an earlier release made to a release signing value hands nothing out', async (t) => {
  const b = await broker(t)
  const g = await b.grantFor([op], true)
  b.enroll()
  assert.equal((await b.allow()).statusCode, 200)
  const marker = 'synthetic-signing-key-marker'
  const value = JSON.stringify({ schema: 'openpassword.release-signing/1', ed25519_key: marker })
  const item = (await b.send('POST', '/admin/items', { title: 'Signer', username: '', value }, b.h)).json().id as string
  // As an upgraded vault holds it: the connection's credential is the linked item.
  b.dbRun("UPDATE connections SET secret='' WHERE id=?", b.connection)
  b.dbRun('INSERT INTO connection_items(conn,item) VALUES(?,?)', b.connection, item)
  const refused = await b.reveal(g.token!, 'after-upgrade')
  assert.equal(refused.statusCode, 409, refused.body)
  assert.match(refused.body, /release signing key/)
  assert.ok(!refused.body.includes(marker))
})
