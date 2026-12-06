import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { OpenPassword } from '../packages/client/index.ts'
import { approvalLines } from '../server/approvals.ts'
import { service } from '../server/service.ts'

async function broker(
  t: { after(fn: () => unknown): void },
  origin?: string,
  send?: typeof fetch,
  hostsFirst = false,
) {
  const dir = mkdtempSync(join(tmpdir(), 'op-approvals-'))
  const app = service(dir, origin, send, false, hostsFirst)
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const login = await app.inject({
    method: 'POST',
    url: '/admin/login',
    payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') },
  })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  const admin = async (url: string, payload?: object, method: 'GET' | 'POST' | 'DELETE' = 'POST') => {
    const response = await app.inject({ method, url, payload, headers: { cookie } })
    assert.equal(response.statusCode, 200, response.body)
    return response.json()
  }
  const connect = async (provider = 'x') =>
    (
      await admin('/admin/connections', {
        provider,
        label: 'Example',
        external_identity: 'example',
        secret: 'test-secret-example',
      })
    ).connection_id as string
  return { app, address, admin, connect }
}

async function agent(b: Awaited<ReturnType<typeof broker>>, connection: string) {
  const open = new OpenPassword(b.address)
  const pair = await open.pair('test device')
  const grant = await b.admin('/admin/grants', {
    label: 'test device',
    connection_id: connection,
    operations: ['x.publish'],
    hours: 1,
    user_code: pair.user_code,
  })
  const tokens = await open.redeem(pair.device_code)
  const client = new OpenPassword(b.address, tokens.access_token)
  const write = (key: string) =>
    client.invoke(connection, 'x.publish', { text: 'Example' }, key) as Promise<{
      status: string
      execution_id: string
    }>
  return { client, write, grant: grant.device_id as string }
}
const refused = (status: number) => (error: unknown) =>
  (error as { status?: number }).status === status

test('a grant sees where its own approvals stand, and nothing else', async (t) => {
  const b = await broker(t, undefined, async () => Response.json({ data: { id: '1' } }))
  const connection = await b.connect()
  const one = await agent(b, connection)
  const two = await agent(b, connection)
  const key = 'post..1 & 2'
  const waiting = await one.write(key)
  assert.equal(waiting.status, 'approval_required')
  const [line] = await one.client.approvals()
  assert.deepEqual(line, {
    approval_id: waiting.execution_id,
    state: 'waiting',
    operation_id: 'x.publish',
    connection_id: connection,
    idempotency_key: key,
    decided_at: null,
    line: 'Waiting for the owner.',
  })
  assert.deepEqual(await two.client.approvals(), [])
  assert.deepEqual(await two.client.approvals(key), [])

  const workspace = await b.admin('/admin/workspaces', { label: 'Second workspace' })
  await b.admin('/admin/switch', workspace)
  const elsewhere = await agent(b, await b.connect())
  assert.deepEqual(await elsewhere.client.approvals(), [])
  assert.deepEqual(await elsewhere.client.approvals(key), [])
  await b.admin('/admin/switch', { id: 'default' })

  await b.admin('/admin/approvals/' + waiting.execution_id, { approve: true })
  const [approved] = await one.client.approvals(key)
  assert.equal(approved.state, 'approved')
  assert.match(approved.decided_at ?? '', /^\d{4}-\d\d-\d\dT/)
  assert.equal(
    approved.line,
    `Approved at ${approved.decided_at!.slice(11, 19)}Z. Invoke again with the same key now; it runs once.`,
  )
  assert.equal((await one.write(key)).status, 'confirmed')
  const [executed] = await one.client.approvals(key)
  assert.equal(executed.state, 'executed')
  assert.equal(executed.decided_at, approved.decided_at)
  assert.ok(!JSON.stringify(executed).includes('Example'))

  await b.admin('/admin/grants/' + one.grant, undefined, 'DELETE')
  await assert.rejects(one.client.approvals(), refused(401))
})

test('the list is the newest fifty, and an expired grant is refused', async (t) => {
  const b = await broker(t)
  const one = await agent(b, await b.connect())
  for (let n = 1; n <= 52; n++) await one.write('key-' + n)
  const lines = await one.client.approvals()
  assert.equal(lines.length, 50)
  assert.equal(lines[0].idempotency_key, 'key-52')
  assert.equal(lines.at(-1)!.idempotency_key, 'key-3')
  assert.equal((await one.client.approvals('key-1')).length, 1)
  await assert.rejects(one.client.approvals(''), refused(422))
  await assert.rejects(one.client.approvals('k'.repeat(201)), refused(422))
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 3600_000 })
  await assert.rejects(one.client.approvals(), refused(401))
})

test('a host-bound grant needs its host proof', async (t) => {
  const origin = 'https://vault.example'
  const b = await broker(t, origin, undefined, true)
  const connection = await b.connect()
  const host = await b.admin('/admin/hosts', { label: 'Example host' })
  const keys = generateKeyPairSync('ed25519')
  const hash = (value: string) => createHash('sha256').update(value).digest('hex')
  const proof = async (...[at, method, path, authorization, body]: unknown[]) => {
    const fingerprint = hash(
      JSON.stringify([at, method, path, hash(String(authorization)), hash(String(body))]),
    )
    const parts = [host.id, String(Date.now()), randomBytes(16).toString('base64url')]
    const signature = sign(
      null,
      Buffer.from(['OpenPassword.host.1', ...parts, fingerprint].join('.')),
      keys.privateKey,
    ).toString('base64url')
    return { 'OpenPassword-Host': [...parts, signature].join('.') }
  }
  // The proof names the public origin; the request goes to the loopback listener.
  const signer = (_: string, method: string, path: string, authorization: string, body: unknown) =>
    proof(origin, method, path, authorization, body)
  const enrolled = await b.app.inject({
    method: 'POST',
    url: '/v1/hosts/enroll',
    headers: { 'openpassword-protocol-version': '1' },
    payload: { ticket: host.ticket, key: keys.publicKey.export({ format: 'jwk' }).x },
  })
  assert.equal(enrolled.statusCode, 200, enrolled.body)
  const open = new OpenPassword(b.address, undefined, signer)
  const pair = await open.pair('host device')
  await b.admin('/admin/grants', {
    label: 'host device',
    host_request: pair.pairing_id,
    connection_id: connection,
    operations: ['x.publish'],
    hours: 1,
  })
  const tokens = await open.redeem(pair.device_code)
  const signed = new OpenPassword(b.address, tokens.access_token, signer)
  await signed.invoke(connection, 'x.publish', { text: 'Example' }, 'a..b')
  assert.equal((await signed.approvals('a..b')).length, 1)
  await assert.rejects(new OpenPassword(b.address, tokens.access_token).approvals(), refused(403))
})

test('an undecided or unused request from an earlier connection revision is not listed', async (t) => {
  const b = await broker(t)
  const connection = await b.connect()
  const one = await agent(b, connection)
  const unused = await one.write('unused')
  const declined = await one.write('declined')
  await one.write('undecided')
  await b.admin('/admin/approvals/' + unused.execution_id, { approve: true })
  await b.admin('/admin/approvals/' + declined.execution_id, { approve: false })
  assert.equal((await one.client.approvals()).length, 3)
  await b.admin('/admin/connections/' + connection + '/rotate', { secret: 'rotated-example' })
  assert.deepEqual(
    (await one.client.approvals()).map((line) => [line.idempotency_key, line.state]),
    [['declined', 'declined']],
  )
})

test('a request withdrawn without being declined is not listed', (t) => {
  // A grant that withdraws its requests cannot ask afterwards, so the stored rows are set up directly.
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(
    'CREATE TABLE runs(id TEXT,tenant TEXT,actor TEXT,conn TEXT,op TEXT,idem TEXT,revision INTEGER,state TEXT,created INTEGER);' +
      'CREATE TABLE events(tenant TEXT,action TEXT,subject TEXT,at INTEGER)',
  )
  const run = db.prepare("INSERT INTO runs VALUES(?,'t','a','c','x.publish',?,1,'denied',?)")
  run.run('never-decided', 'k1', 1)
  run.run('approved-then-withdrawn', 'k2', 2)
  run.run('declined', 'k3', 3)
  const event = db.prepare("INSERT INTO events VALUES('t',?,?,0)")
  event.run('Request approved', 'approved-then-withdrawn')
  event.run('Request denied', 'declined')
  const lines = approvalLines(db, { tenant: 't', actor: 'a', connection: 'c', revision: 1 })
  assert.deepEqual(
    lines.map((line) => line.approval_id),
    ['declined'],
  )
})
