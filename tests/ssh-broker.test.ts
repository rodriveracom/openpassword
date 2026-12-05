import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import { Refusal } from '../server/refusal.ts'
import { sshBroker } from '../server/ssh-broker.ts'

// The broker module with its neighbours replaced by small fixtures: a clock the test moves, a grant and a host named by
// headers, and a seal that only has to be reversible. Synthetic data only.
const SNAPSHOT = 'OpenPassword.ssh.snapshot.1\n'
const string = (value: string | Buffer) => {
  const bytes = Buffer.from(value),
    n = Buffer.alloc(4)
  n.writeUInt32BE(bytes.length)
  return Buffer.concat([n, bytes])
}
function sshKey() {
  const x = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x!
  return 'ssh-ed25519 ' + Buffer.concat([string('ssh-ed25519'), string(Buffer.from(x, 'base64url'))]).toString('base64')
}
const keeperHost = '11111111-1111-4111-8111-111111111111'
const requesterHost = '22222222-2222-4222-8222-222222222222'
const otherHost = '33333333-3333-4333-8333-333333333333'
const grantId = '44444444-4444-4444-8444-444444444444'
const strangerGrant = '55555555-5555-4555-8555-555555555555'
const unboundGrant = '66666666-6666-4666-8666-666666666666'
const sources = ['192.0.2.0/29']

async function fixture(t: TestContext) {
  let clock = Date.UTC(2026, 11, 2, 12, 0, 0)
  const events: string[] = []
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE cli_hosts(id TEXT PRIMARY KEY,tenant TEXT,label TEXT,ticket TEXT,expires INTEGER,pub TEXT,revoked INTEGER DEFAULT 0);
    CREATE TABLE host_grants(grant_id TEXT PRIMARY KEY,host TEXT);
    CREATE TABLE stops(tenant TEXT PRIMARY KEY,paused INTEGER);
    CREATE TABLE grants(id TEXT PRIMARY KEY,tenant TEXT,active INTEGER,expires INTEGER);
    CREATE TABLE passkeys(id TEXT,profile TEXT,handle TEXT,pub BLOB,counter INTEGER,label TEXT);`)
  for (const id of [keeperHost, requesterHost, otherHost])
    db.prepare("INSERT INTO cli_hosts VALUES(?,'t1','fixture','',0,'pub',0)").run(id)
  for (const id of [grantId, strangerGrant, unboundGrant])
    db.prepare("INSERT INTO grants VALUES(?,'t1',1,4102444800000)").run(id)
  db.prepare('INSERT INTO host_grants VALUES(?,?)').run(grantId, requesterHost)
  db.prepare('INSERT INTO host_grants VALUES(?,?)').run(strangerGrant, otherHost)
  const api = Fastify()
  api.setErrorHandler((err: Error & { statusCode?: number }, _r, reply) => {
    const status = err.name === 'ZodError' ? 422 : err.statusCode || 500
    reply.code(status).send({ detail: err.message, ...(err instanceof Refusal && err.code ? { code: err.code } : {}) })
  })
  sshBroker(api, db, {
    now: () => clock,
    seal: (value, context) => JSON.stringify({ context, value }),
    open: (value, context) => {
      const saved = JSON.parse(value)
      assert.equal(saved.context, context)
      return saved.value
    },
    event: (_tenant, action) => void events.push(action),
    session: (r) => ({ tenant: 't1', role: String(r.headers['x-role'] ?? 'owner') }),
    grant: (r) => {
      const id = String(r.headers.authorization ?? '').replace('Bearer ', '')
      if (![grantId, strangerGrant, unboundGrant].includes(id)) throw new Refusal(401, 'Device bearer required')
      return { id, tenant: 't1' }
    },
    identity: (r) => {
      const id = r.headers['x-host']
      return id ? (db.prepare('SELECT id,tenant FROM cli_hosts WHERE id=? AND revoked=0').get(String(id)) as any) : undefined
    },
  })
  await api.ready()
  t.after(() => api.close())
  const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object, headers: Record<string, string> = {}) => {
    const r = await api.inject({
      method,
      url,
      headers: { 'content-type': 'application/json', ...headers },
      ...(payload || method === 'DELETE' ? { payload: payload ?? {} } : {}),
    })
    return { status: r.statusCode, body: r.json() as any }
  }
  const asGrant = (id = grantId) => ({ authorization: 'Bearer ' + id })
  const asKeeper = { 'x-host': keeperHost }
  const owner = { 'x-role': 'owner' }
  const target = async (extra: object = {}) =>
    (await call('POST', '/admin/ssh/targets', { name: 'test-1', keeper_host: keeperHost, sources, grants: [grantId], ...extra }, owner)).body
  const poll = (headers = asKeeper) => call('POST', '/v1/ssh/keeper/poll', {}, headers)
  const key = sshKey()
  const ask = (targetId: string, extra: object = {}, idem = 'a'.repeat(16), headers: Record<string, string> = asGrant()) =>
    call(
      'POST',
      '/v1/ssh/requests',
      { target_id: targetId, public_key: key, purpose: 'run the checks', idempotency_key: idem, ...extra },
      headers,
    )
  const decide = (id: string, digest: string, which = 'approve') =>
    call('POST', '/admin/ssh/requests/' + id, { decision: which, shown_request_sha256: digest }, owner)
  const approved = async (targetId: string) => {
    const made = (await ask(targetId, {}, crypto.randomUUID().replaceAll('-', ''))).body
    assert.equal((await decide(made.id, made.intent_sha256)).status, 200)
    return made
  }
  const report = (lease: string, state: string, counts: object = {}) =>
    call('POST', '/v1/ssh/keeper/report', { lease_id: lease, state, counts }, asKeeper)
  const enroll = () => db.prepare("INSERT INTO passkeys VALUES('c','owner','h',x'00',0,'fixture')").run()
  return { events, db, call, asGrant, asKeeper, owner, target, poll, ask, decide, approved, report, enroll, tick: (ms: number) => (clock += ms) }
}
const code = (r: { body: { code?: string } }) => r.body.code

test('a lease runs from request to removal and issues one certificate, once', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  assert.match(target.authority, /^ssh-ed25519 [A-Za-z0-9+/]+$/)
  assert.equal(JSON.stringify(target).includes('PRIVATE'), false)
  assert.equal(target.keys, undefined)
  const first = await f.poll()
  assert.equal(first.status, 200)
  const made = (await f.ask(target.id)).body
  assert.equal(made.state, 'requested')
  assert.match(made.principal, /^op-[a-z2-7]{12}$/)
  assert.equal(made.certificate, undefined)
  assert.equal((await f.decide(made.id, made.intent_sha256)).body.state, 'approved')
  assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + made.id + ':issue', {}, f.asGrant())), 'ssh_host_not_ready')
  const snapshot = (await f.poll()).body
  assert.ok(snapshot.sequence > first.body.sequence)
  const signed = JSON.parse(snapshot.snapshot)
  assert.equal(signed.host, keeperHost)
  assert.deepEqual(
    signed.wanted.map((x: any) => [x.lease, x.user]),
    [[made.id, made.principal]],
  )
  assert.equal(
    verify(
      null,
      Buffer.from(SNAPSHOT + snapshot.snapshot),
      createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: target.snapshot_key } }),
      Buffer.from(snapshot.signature, 'base64url'),
    ),
    true,
  )
  assert.equal((await f.report(made.id, 'ready', { users: 1 })).status, 200)
  const issued = await f.call('POST', '/v1/ssh/requests/' + made.id + ':issue', {}, f.asGrant())
  assert.equal(issued.status, 200, JSON.stringify(issued.body))
  assert.equal(issued.body.state, 'issued')
  const blob = Buffer.from(issued.body.certificate.split(' ')[1], 'base64')
  assert.ok(blob.includes(Buffer.from(made.principal)))
  assert.ok(blob.includes(Buffer.from('openpassword:' + made.id + ':' + grantId)))
  // Never a second certificate for one lease, however it is asked.
  const again = await f.call('POST', '/v1/ssh/requests/' + made.id + ':issue', {}, f.asGrant())
  assert.equal(code(again), 'ssh_lease_invalid')
  const read = await f.call('GET', '/v1/ssh/requests/' + made.id, undefined, f.asGrant())
  assert.equal(read.body.certificate, issued.body.certificate)
  assert.equal((await f.call('POST', '/v1/ssh/requests/' + made.id + ':end', {}, f.asGrant())).body.state, 'ending')
  assert.deepEqual(JSON.parse((await f.poll()).body.snapshot).wanted, [])
  assert.equal((await f.report(made.id, 'removed', { users: 0, processes: 0 })).status, 200)
  const done = await f.call('GET', '/admin/ssh/requests/' + made.id, undefined, f.owner)
  assert.equal(done.body.state, 'removed')
  assert.deepEqual(done.body.counts, { users: 0, processes: 0 })
  assert.equal((await f.call('GET', '/v1/ssh/requests/' + made.id, undefined, f.asGrant())).body.certificate, undefined)
  assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + made.id + ':issue', {}, f.asGrant())), 'ssh_lease_ended')
})

test('refusals carry their codes', async (t) => {
  const f = await fixture(t)
  const target = await f.target()
  // The host has not polled yet.
  assert.equal(code(await f.ask(target.id)), 'ssh_host_unavailable')
  await f.poll()
  assert.equal(code(await f.ask(target.id, { public_key: 'ssh-rsa AAAA' })), 'ssh_public_key_invalid')
  assert.equal(code(await f.ask(target.id, { login_seconds: 7200 })), 'ssh_lifetime_invalid')
  assert.equal(code(await f.ask(target.id, { lease_seconds: 30 })), 'ssh_lifetime_invalid')
  // A lease must leave room to issue after the host has made the user: five minutes at least.
  assert.equal(code(await f.ask(target.id, { lease_seconds: 299, login_seconds: 60 })), 'ssh_lifetime_invalid')
  assert.equal((await f.ask(target.id, { lease_seconds: 300, login_seconds: 60 }, 'l'.repeat(16))).status, 200)
  assert.equal(code(await f.ask(target.id, { lease_seconds: 600, login_seconds: 900 })), 'ssh_lifetime_invalid')
  // A grant the target does not list, or that does not exist, learns nothing about the target.
  assert.equal((await f.ask(target.id, {}, 'b'.repeat(16), f.asGrant(strangerGrant))).status, 404)
  assert.equal((await f.ask(target.id, {}, 'b'.repeat(16), {})).status, 401)
  assert.equal(code(await f.ask(target.id, {}, 'b'.repeat(16), f.asGrant(unboundGrant))), 'ssh_grant_unbound')
  const one = await f.ask(target.id, {}, 'c'.repeat(16))
  assert.equal(one.status, 200)
  const same = await f.ask(target.id, {}, 'c'.repeat(16), f.asGrant())
  assert.equal(same.body.id, one.body.id)
  assert.equal(code(await f.ask(target.id, { purpose: 'something else' }, 'c'.repeat(16))), 'ssh_request_changed_under_key')
  await f.ask(target.id, {}, 'd'.repeat(16))
  assert.equal(code(await f.ask(target.id, {}, 'f'.repeat(16))), 'ssh_requests_open_limit')

  // Deciding.
  assert.equal(code(await f.decide(one.body.id, one.body.intent_sha256)), 'ssh_passkey_required')
  f.enroll()
  assert.equal(code(await f.decide(one.body.id, '0'.repeat(64))), 'ssh_request_changed')
  assert.equal((await f.decide(one.body.id, one.body.intent_sha256, 'deny')).body.state, 'denied')
  assert.equal(code(await f.decide(one.body.id, one.body.intent_sha256)), 'ssh_request_denied')
  assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + one.body.id + ':issue', {}, f.asGrant())), 'ssh_request_denied')
  const waiting = (await f.call('GET', '/admin/ssh/requests', undefined, f.owner)).body.requests.find((x: any) => x.state === 'requested')
  assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + waiting.id + ':issue', {}, f.asGrant())), 'ssh_request_not_approved')
  f.tick(601000)
  assert.equal(code(await f.decide(waiting.id, waiting.intent_sha256)), 'ssh_request_expired')
  // Not an owner: no decision at all.
  assert.equal((await f.call('POST', '/admin/ssh/requests/' + waiting.id, { decision: 'deny', shown_request_sha256: '0'.repeat(64) }, { 'x-role': 'viewer' })).status, 403)
})

test('a target change after the request refuses the issue; a retired target ends its leases', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const made = await f.approved(target.id)
  await f.poll()
  await f.report(made.id, 'ready')
  const edit = await f.call('POST', '/admin/ssh/targets/' + target.id, { name: 'test-1', keeper_host: keeperHost, sources, grants: [grantId], capacity: 4 }, f.owner)
  assert.equal(edit.body.revision, 2)
  assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + made.id + ':issue', {}, f.asGrant())), 'ssh_target_changed')
  assert.equal((await f.call('DELETE', '/admin/ssh/targets/' + target.id, undefined, f.owner)).status, 200)
  assert.equal(((await f.call('GET', '/admin/ssh/requests/' + made.id, undefined, f.owner)).body.state), 'ending')
  // The old keeper keeps a restricted channel until its leases are removed: it is told, in a signed empty list, to
  // remove them, and may report only removal or what it could not clean. It makes nothing new.
  const told = await f.poll()
  assert.equal(told.status, 200)
  assert.deepEqual(JSON.parse(told.body.snapshot).wanted, [])
  assert.equal(code(await f.report(made.id, 'ready')), 'ssh_lease_invalid')
  assert.equal((await f.report(made.id, 'removed', { users: 0 })).status, 200)
  // Nothing left to remove: the channel closes.
  assert.equal((await f.poll()).status, 403)
  assert.equal((await f.report(made.id, 'removed', { users: 0 })).status, 403)
})

test('a target with leases on it keeps its host, source prefixes and grants', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const made = await f.approved(target.id)
  await f.poll()
  await f.report(made.id, 'ready')
  const edit = (extra: object) =>
    f.call('POST', '/admin/ssh/targets/' + target.id, { name: 'test-1', keeper_host: keeperHost, sources, grants: [grantId], ...extra }, f.owner)
  assert.equal(code(await edit({ keeper_host: otherHost })), 'ssh_target_changed')
  assert.equal(code(await edit({ sources: ['198.51.100.0/29'] })), 'ssh_target_changed')
  assert.equal(code(await edit({ grants: [] })), 'ssh_target_changed')
  assert.equal(code(await edit({ grants: [grantId, strangerGrant] })), 'ssh_target_changed')
  // A name or a limit may change; the lease then waits on a new revision before it can issue.
  assert.equal((await edit({ name: 'renamed', capacity: 3 })).status, 200)
  // A retired target is not brought back while it still has leases.
  await f.call('DELETE', '/admin/ssh/targets/' + target.id, undefined, f.owner)
  assert.equal(code(await edit({})), 'ssh_target_changed')
  // Once the host has reported the lease removed, the target can be changed freely.
  await f.poll()
  await f.report(made.id, 'removed', { users: 0 })
  assert.equal((await edit({ keeper_host: otherHost, grants: [] })).status, 200)
})

test('approval checks the host and its limits again, and a lease that is ending still holds its place', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ capacity: 1 })
  await f.poll()
  const a = (await f.ask(target.id, {}, 'a'.repeat(16))).body,
    b = (await f.ask(target.id, {}, 'b'.repeat(16))).body
  // The keeper has gone quiet while the owner thought about it.
  f.tick(61000)
  assert.equal(code(await f.decide(a.id, a.intent_sha256)), 'ssh_host_unavailable')
  await f.poll()
  assert.equal((await f.decide(a.id, a.intent_sha256)).status, 200)
  // One place, taken. The second request waited for it.
  assert.equal(code(await f.decide(b.id, b.intent_sha256)), 'ssh_host_unavailable')
  await f.poll()
  await f.report(a.id, 'ready')
  assert.equal((await f.call('POST', '/v1/ssh/requests/' + a.id + ':end', {}, f.asGrant())).body.state, 'ending')
  // Ending is not gone: the user is on the host until the keeper says so.
  assert.equal(code(await f.decide(b.id, b.intent_sha256)), 'ssh_host_unavailable')
  await f.poll()
  assert.equal((await f.report(a.id, 'removed', { users: 0 })).status, 200)
  assert.equal((await f.decide(b.id, b.intent_sha256)).status, 200)
})

test('three unclean leases stop an approval until the owner clears them after a verified cleanup', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ grants: [grantId, strangerGrant] })
  await f.poll()
  const waiting = (await f.ask(target.id, {}, 'w'.repeat(16))).body
  const unclean: string[] = []
  for (let i = 0; i < 3; i++) {
    const made = (await f.ask(target.id, {}, 'x'.repeat(15) + i, f.asGrant(strangerGrant))).body
    assert.equal((await f.decide(made.id, made.intent_sha256)).status, 200)
    await f.poll()
    assert.equal((await f.report(made.id, 'unclean', { processes: 1 })).status, 200)
    unclean.push(made.id)
  }
  assert.equal(code(await f.decide(waiting.id, waiting.intent_sha256)), 'ssh_host_unavailable')
  const clear = (id: string) => f.call('POST', '/admin/ssh/leases/' + id + '/clear', {}, f.owner)
  // Not before the keeper has said, with zero counts, that nothing is left.
  assert.equal(code(await clear(unclean[0])), 'ssh_cleanup_unverified')
  assert.equal((await f.report(unclean[0], 'removed', {})).status, 200)
  assert.equal(code(await clear(unclean[0])), 'ssh_cleanup_unverified')
  assert.equal((await f.report(unclean[0], 'removed', { users: 0, files: 2 })).status, 200)
  assert.equal(code(await clear(unclean[0])), 'ssh_cleanup_unverified')
  assert.equal((await f.report(unclean[0], 'removed', { users: 0, files: 0 })).status, 200)
  assert.equal((await clear(unclean[0])).body.state, 'cleared')
  assert.equal(code(await clear(unclean[0])), 'ssh_lease_invalid')
  assert.equal(code(await f.call('POST', '/admin/ssh/leases/' + waiting.id + '/clear', {}, f.owner)), 'ssh_lease_invalid')
  assert.equal((await f.call('POST', '/admin/ssh/leases/' + unclean[1] + '/clear', {}, { 'x-role': 'viewer' })).status, 403)
  assert.ok(f.events.includes('SSH unclean lease cleared by owner'))
  // Two are left: below the budget, so the waiting request can be approved.
  assert.equal((await f.decide(waiting.id, waiting.intent_sha256)).status, 200)
})

test('a withdrawn request and one nobody decided on end the same way and are recorded apart', async (t) => {
  const f = await fixture(t)
  const target = await f.target()
  await f.poll()
  const a = (await f.ask(target.id, {}, 'a'.repeat(16))).body,
    b = (await f.ask(target.id, {}, 'b'.repeat(16))).body
  assert.equal((await f.call('POST', '/v1/ssh/requests/' + a.id + ':end', {}, f.asGrant())).body.state, 'expired')
  assert.ok(f.events.includes('SSH request withdrawn'))
  assert.equal(f.events.includes('SSH request expired undecided'), false)
  f.tick(601000)
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + b.id, undefined, f.owner)).body.state, 'expired')
  assert.ok(f.events.includes('SSH request expired undecided'))
})

test('the target is validated and its keeper is one enrolled host', async (t) => {
  const f = await fixture(t)
  for (const bad of [
    { sources: ['192.0.2.0/24'] },
    { sources: ['192.0.2.1/29'] },
    { keeper_host: '99999999-9999-4999-8999-999999999999' },
    { login_max: 3600, lease_max: 600 },
  ])
    assert.equal(code(await f.call('POST', '/admin/ssh/targets', { name: 'x', keeper_host: keeperHost, sources, grants: [], ...bad }, f.owner)), 'ssh_target_invalid')
  await f.target()
  // One keeper serves one target.
  assert.equal(code(await f.call('POST', '/admin/ssh/targets', { name: 'other', keeper_host: keeperHost, sources, grants: [] }, f.owner)), 'ssh_target_invalid')
  assert.equal((await f.call('POST', '/admin/ssh/targets', { name: 'y', keeper_host: otherHost, sources, grants: [] }, { 'x-role': 'viewer' })).status, 403)
})

test('the keeper sees only live leases, in a signed list that moves forward', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ capacity: 2 })
  await f.poll()
  const a = await f.approved(target.id)
  const b = await f.approved(target.id)
  const list = async () => JSON.parse((await f.poll()).body.snapshot).wanted.map((x: any) => x.lease).sort()
  assert.deepEqual(await list(), [a.id, b.id].sort())
  // Capacity is a limit on live leases.
  assert.equal(code(await f.ask(target.id, {}, 'g'.repeat(16))), 'ssh_host_unavailable')
  // Not ready within two minutes: failed, and gone from the list so the keeper removes what it made.
  await f.report(a.id, 'ready')
  f.tick(121000)
  await f.poll()
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + b.id, undefined, f.owner)).body.state, 'failed')
  assert.deepEqual(await list(), [a.id])
  // A lease whose end has passed leaves the list on its own, and is shown as expired.
  f.tick(3600000)
  assert.deepEqual(await list(), [])
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + a.id, undefined, f.owner)).body.state, 'expired')
  // Accounts that may still be on the host keep their places until the keeper has verified their removal.
  assert.equal(code(await f.ask(target.id, {}, 'h'.repeat(16))), 'ssh_host_unavailable')
  assert.equal((await f.report(b.id, 'removed', { users: 0 })).status, 200)
  assert.equal((await f.report(a.id, 'removed', { users: 0 })).status, 200)
  // The keeper cannot call a live lease removed, or invent a lease.
  const c = await f.approved(target.id)
  assert.equal(code(await f.report(c.id, 'removed')), 'ssh_lease_invalid')
  assert.equal((await f.report('77777777-7777-4777-8777-777777777777', 'ready')).status, 404)
  // Only the keeper host of a target may poll or report; another enrolled host may not.
  assert.equal((await f.call('POST', '/v1/ssh/keeper/poll', {}, { 'x-host': otherHost })).status, 403)
  assert.equal((await f.call('POST', '/v1/ssh/keeper/poll', {})).status, 403)
  const sequences = [(await f.poll()).body.sequence, (await f.poll()).body.sequence]
  assert.ok(sequences[1] > sequences[0])
})

test('a request is read only by the grant and host that made it, and certificates are numbered per target', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ grants: [grantId, strangerGrant] })
  await f.poll()
  const a = await f.approved(target.id)
  const b = await f.approved(target.id)
  await f.poll()
  await f.report(a.id, 'ready')
  await f.report(b.id, 'ready')
  assert.equal((await f.call('GET', '/v1/ssh/requests/' + a.id, undefined, f.asGrant(strangerGrant))).status, 404)
  assert.equal((await f.call('POST', '/v1/ssh/requests/' + a.id + ':issue', {}, f.asGrant(strangerGrant))).status, 404)
  const one = (await f.call('POST', '/v1/ssh/requests/' + a.id + ':issue', {}, f.asGrant())).body
  const two = (await f.call('POST', '/v1/ssh/requests/' + b.id + ':issue', {}, f.asGrant())).body
  assert.notEqual(one.certificate, two.certificate)
  const rows = f.db.prepare('SELECT serial FROM ssh_requests WHERE state=\'issued\' ORDER BY serial').all().map((x) => Number(x.serial))
  assert.deepEqual(rows, [1, 2])
})

test('a host with three unclean leases takes no new request', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const ids: string[] = []
  for (let i = 0; i < 3; i++) {
    const made = await f.approved(target.id)
    ids.push(made.id)
    await f.poll()
    // A lease that is not ready in time is failed; the keeper then reports what it could not clean.
    assert.equal((await f.report(made.id, 'unclean', { processes: 1 })).status, 200)
  }
  assert.equal(code(await f.ask(target.id, {}, 'u'.repeat(16))), 'ssh_host_unavailable')
  assert.equal(ids.length, 3)
  await f.report(ids[0], 'removed', { users: 0 })
  assert.equal((await f.call('POST', '/admin/ssh/leases/' + ids[0] + '/clear', {}, f.owner)).body.state, 'cleared')
  assert.equal((await f.ask(target.id, {}, 'u'.repeat(16))).status, 200)
})

test('a lease the keeper never saw is closed by the broker and holds nothing open', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ capacity: 1 })
  await f.poll()
  const a = await f.approved(target.id)
  // Approved, but no list naming it has been fetched: nothing can be on the host, whatever ends it.
  assert.equal((await f.call('POST', '/v1/ssh/requests/' + a.id + ':end', {}, f.asGrant())).body.state, 'removed')
  const b = await f.approved(target.id)
  assert.equal((await f.call('POST', '/admin/ssh/requests/' + b.id + '/end', {}, f.owner)).body.state, 'removed')
  // Both left a place free, and a retired target with only such leases has nothing to drain.
  const c = await f.approved(target.id)
  assert.equal((await f.call('DELETE', '/admin/ssh/targets/' + target.id, undefined, f.owner)).status, 200)
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + c.id, undefined, f.owner)).body.state, 'removed')
  assert.equal((await f.poll()).status, 403)
})

test('an announced lease keeps the retired target open until a verified removal, and an unclean report does not close it', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const a = await f.approved(target.id)
  await f.poll()
  const never = await f.approved(target.id)
  await f.call('DELETE', '/admin/ssh/targets/' + target.id, undefined, f.owner)
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + never.id, undefined, f.owner)).body.state, 'removed')
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + a.id, undefined, f.owner)).body.state, 'ending')
  assert.equal((await f.report(a.id, 'unclean', { processes: 2 })).status, 200)
  assert.equal((await f.poll()).status, 200)
  assert.equal((await f.report(a.id, 'removed', { processes: 1 })).status, 200)
  assert.equal((await f.report(a.id, 'removed', {})).status, 200)
  assert.equal((await f.poll()).status, 200)
  assert.equal((await f.report(a.id, 'removed', { processes: 0, users: 0 })).status, 200)
  assert.equal((await f.poll()).status, 403)
})

test('a later failed cleanup takes back an earlier verified one', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const a = await f.approved(target.id)
  await f.poll()
  await f.report(a.id, 'unclean', { processes: 1 })
  await f.report(a.id, 'removed', { processes: 0 })
  const verified = () => f.db.prepare('SELECT cleanup_verified AS v FROM ssh_requests WHERE id=?').get(a.id)!.v
  assert.equal(verified(), 1)
  await f.report(a.id, 'unclean', { processes: 3 })
  assert.equal(verified(), 0)
  assert.equal(code(await f.call('POST', '/admin/ssh/leases/' + a.id + '/clear', {}, f.owner)), 'ssh_cleanup_unverified')
  // An incomplete removal after a verified one does the same.
  await f.report(a.id, 'removed', { processes: 0 })
  assert.equal(verified(), 1)
  await f.report(a.id, 'removed', { processes: 1 })
  assert.equal(verified(), 0)
})

test('failed, expired and unclean leases hold their places until their removal is verified, apart from the budgets', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ capacity: 1 })
  await f.poll()
  const a = await f.approved(target.id)
  await f.poll()
  await f.report(a.id, 'unclean', { processes: 1 })
  assert.equal(code(await f.ask(target.id, {}, 'k'.repeat(16))), 'ssh_host_unavailable')
  // An incomplete removal does not free the place; a verified one does, though the lease still counts as unclean.
  await f.report(a.id, 'removed', { processes: 1 })
  assert.equal(code(await f.ask(target.id, {}, 'k'.repeat(16))), 'ssh_host_unavailable')
  await f.report(a.id, 'removed', { processes: 0 })
  assert.equal((await f.ask(target.id, {}, 'k'.repeat(16))).status, 200)
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM ssh_requests WHERE state='unclean'").get()!.n, 1)
})

test('approval checks the requester again, and a pause schedules nothing', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ grants: [grantId, strangerGrant] })
  await f.poll()
  const ask = async (key: string) => (await f.ask(target.id, {}, key.repeat(16))).body
  // The grant is revoked, or has expired, while the owner decides.
  let q = await ask('a')
  f.db.prepare('UPDATE grants SET active=0 WHERE id=?').run(grantId)
  assert.equal(code(await f.decide(q.id, q.intent_sha256)), 'ssh_grant_unbound')
  f.db.prepare('UPDATE grants SET active=1,expires=1 WHERE id=?').run(grantId)
  assert.equal(code(await f.decide(q.id, q.intent_sha256)), 'ssh_grant_unbound')
  f.db.prepare('UPDATE grants SET expires=4102444800000 WHERE id=?').run(grantId)
  // The grant is bound to another host now, or the host that asked is revoked.
  f.db.prepare('UPDATE host_grants SET host=? WHERE grant_id=?').run(otherHost, grantId)
  assert.equal(code(await f.decide(q.id, q.intent_sha256)), 'ssh_grant_unbound')
  f.db.prepare('UPDATE host_grants SET host=? WHERE grant_id=?').run(requesterHost, grantId)
  f.db.prepare('UPDATE cli_hosts SET revoked=1 WHERE id=?').run(requesterHost)
  assert.equal(code(await f.decide(q.id, q.intent_sha256)), 'ssh_grant_unbound')
  f.db.prepare('UPDATE cli_hosts SET revoked=0 WHERE id=?').run(requesterHost)
  // The broker is paused: no approval, and an approved lease is not made while the pause lasts.
  f.db.prepare('INSERT INTO stops VALUES(?,1)').run('t1')
  assert.equal((await f.decide(q.id, q.intent_sha256)).status, 403)
  f.db.prepare('DELETE FROM stops').run()
  assert.equal((await f.decide(q.id, q.intent_sha256)).status, 200)
  f.db.prepare('INSERT INTO stops VALUES(?,1)').run('t1')
  const wanted = async () => JSON.parse((await f.poll()).body.snapshot).wanted
  assert.deepEqual(await wanted(), [])
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + q.id, undefined, f.owner)).body.state, 'approved')
  // Waiting out the time to make it, the lease fails having never been announced, and holds no place.
  f.tick(121000)
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + q.id, undefined, f.owner)).body.state, 'failed')
  f.db.prepare('DELETE FROM stops').run()
  await f.poll()
  q = await ask('b')
  assert.equal((await f.decide(q.id, q.intent_sha256)).status, 200)
  assert.equal(f.db.prepare('SELECT announced FROM ssh_requests WHERE id=?').get(q.id)!.announced, 0)
  assert.equal((await wanted()).length, 1)
  assert.equal(f.db.prepare('SELECT announced FROM ssh_requests WHERE id=?').get(q.id)!.announced, 1)
})

test('an approved lease that no poll has announced does not survive an edit of its target', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ capacity: 4 })
  await f.poll()
  const edit = (extra: object) =>
    f.call('POST', '/admin/ssh/targets/' + target.id, { name: 'test-1', keeper_host: keeperHost, sources, grants: [grantId], ...extra }, f.owner)
  const state = async (id: string) => (await f.call('GET', '/admin/ssh/requests/' + id, undefined, f.owner)).body.state
  // Approved, and the keeper has not polled since: the target is then changed, even only in its sources.
  const a = await f.approved(target.id)
  assert.equal((await edit({ sources: ['198.51.100.0/29'] })).status, 200)
  assert.equal(await state(a.id), 'removed')
  assert.ok(f.events.includes('SSH lease closed before it was made: the target changed'))
  // The next list does not name it, and it is not promoted.
  assert.deepEqual(JSON.parse((await f.poll()).body.snapshot).wanted, [])
  assert.equal(await state(a.id), 'removed')
  assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + a.id + ':issue', {}, f.asGrant())), 'ssh_lease_ended')
  // A change that is only a name or a limit does the same: the terms the owner approved are no longer the target's.
  const b = await f.approved(target.id)
  assert.equal((await edit({ name: 'renamed', sources: ['198.51.100.0/29'] })).status, 200)
  assert.equal(await state(b.id), 'removed')
  // An approval made after the edit is promoted as usual.
  const c = await f.approved(target.id)
  assert.deepEqual(JSON.parse((await f.poll()).body.snapshot).wanted.map((x: any) => x.lease), [c.id])
  // A lease that was already announced is not closed by an edit; it keeps its terms.
  assert.equal((await edit({ name: 'again', sources: ['198.51.100.0/29'] })).status, 200)
  assert.equal(await state(c.id), 'creating')
})

test('a stale approved row is closed at the poll, not promoted', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const a = await f.approved(target.id)
  // A change the edit route did not see: the revision moves under the approved lease.
  f.db.prepare('UPDATE ssh_targets SET revision=revision+1 WHERE id=?').run(target.id)
  assert.deepEqual(JSON.parse((await f.poll()).body.snapshot).wanted, [])
  const row = f.db.prepare('SELECT state,announced FROM ssh_requests WHERE id=?').get(a.id)!
  assert.deepEqual([row.state, row.announced], ['removed', 0])
})
