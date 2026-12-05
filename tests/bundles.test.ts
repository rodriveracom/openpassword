import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { digest } from '../server/store.ts'
import { authenticator } from './authenticator.ts'

// Synthetic accounts and keys only.
const origin = 'http://localhost:3000'
const version = { 'openpassword-protocol-version': '1' }

const line = (label: string, provider = 'openai', extra: object = {}) => ({
  label,
  provider,
  operations: [provider + '.chat'],
  hours: 168,
  model_lease: {
    model: 'example-model',
    calls: 200,
    max_tokens: 1024,
    tariff: {
      budget_micro_usd: 1500000,
      input: 250000,
      output: 2000000,
      source: 'https://example.com/pricing',
      as_of: '2026-12-04',
    },
  },
  ...extra,
})
const request = (...lines: object[]) => ({
  name: 'Example trial',
  note: 'Access for the example agents',
  lines: lines.length ? lines : [line('writer'), line('reviewer')],
})

async function broker(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'op-bundles-'))
  const api = service(dir, origin)
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (
    url: string,
    payload?: object,
    headers: Record<string, string> = {},
    method: 'GET' | 'POST' | 'DELETE' = payload ? 'POST' : 'GET',
  ) => api.inject({ method, url, payload, headers: { ...version, ...headers } })
  const login = async (token = readFileSync(join(dir, 'operator.token'), 'utf8')) => ({
    cookie: String((await send('/admin/login', { token })).headers['set-cookie']).split(';')[0],
  })
  const owner = await login()
  async function connect(provider: string) {
    const made = await send(
      '/admin/connections',
      {
        provider,
        label: 'Example ' + provider,
        external_identity: 'team@example.com',
        secret: 'synthetic-key',
      },
      owner,
    )
    assert.equal(made.statusCode, 200, made.body)
    return String(made.json().connection_id)
  }
  async function host(label = 'example runner') {
    const { id, ticket } = (await send('/admin/hosts', { label }, owner)).json()
    const keys = generateKeyPairSync('ed25519')
    const enrolled = await send('/v1/hosts/enroll', {
      ticket,
      key: keys.publicKey.export({ format: 'jwk' }).x,
    })
    assert.equal(enrolled.statusCode, 200, enrolled.body)
    function headers(url: string, payload?: object, authorization = '') {
      const time = String(Date.now()),
        nonce = randomBytes(16).toString('base64url')
      const fingerprint = digest(
        JSON.stringify([
          origin,
          payload ? 'POST' : 'GET',
          url,
          digest(authorization),
          digest(payload ? JSON.stringify(payload) : ''),
        ]),
      )
      const signature = sign(
        null,
        Buffer.from(['OpenPassword.host.1', id, time, nonce, fingerprint].join('.')),
        keys.privateKey,
      ).toString('base64url')
      return {
        'openpassword-host': [id, time, nonce, signature].join('.'),
        ...(authorization ? { authorization } : {}),
      }
    }
    return {
      id: String(id),
      headers,
      send: (url: string, payload?: object, authorization = '') =>
        send(url, payload, headers(url, payload, authorization)),
    }
  }
  type Host = Awaited<ReturnType<typeof host>>
  async function ask(from: Host, body: object = request()) {
    const made = await from.send('/v1/bundles', body)
    assert.equal(made.statusCode, 200, made.body)
    return made.json() as {
      bundle_id: string
      url: string
      sha256: string
      expires_at: string
      lines: { line: number; label: string; pairing_id: string; device_code: string }[]
    }
  }
  const read = (id: string, as = owner) => send('/admin/bundles/' + id, undefined, as)
  const approve = (id: string, shown_sha256: string, connections: object, as = owner) =>
    send('/admin/bundles/' + id + '/approve', { shown_sha256, connections }, as)
  const collect = (from: Host, code: string) => from.send('/v1/device/token', { device_code: code })
  const count = (table: string) => Number(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()!.n)
  const nothing = () => {
    for (const table of ['grants', 'grant_issuers', 'host_grants', 'model_leases', 'model_budgets'])
      assert.equal(count(table), 0, table)
  }
  return { dir, api, db, send, login, owner, connect, host, ask, read, approve, collect, count, nothing }
}

test('one approval creates every grant, only the asking host collects, and one stop ends them', async (t) => {
  const b = await broker(t)
  const host = await b.host(),
    other = await b.host('other runner')
  const made = await b.ask(host)
  assert.equal(made.url, origin + '/bundles/' + made.bundle_id)
  b.nothing()
  const view = (await b.read(made.bundle_id)).json()
  assert.equal(view.state, 'open')
  assert.equal(view.sha256, made.sha256)
  const stored = String(b.db.prepare('SELECT manifest FROM grant_bundles').get()!.manifest)
  assert.equal(digest(stored), view.sha256)
  assert.deepEqual(view.manifest, JSON.parse(stored))
  assert.deepEqual(view.manifest.host, { id: host.id, label: 'example runner' })
  assert.equal(view.manifest.lines[0].model_lease.tariff.budget_micro_usd, 1500000)
  assert.equal(stored.includes(made.lines[0].device_code), false)
  // The key can be added after the request was made.
  assert.deepEqual(view.providers, [{ id: 'openai', name: 'OpenAI', accounts: [] }])
  const connection = await b.connect('openai')
  assert.equal((await b.read(made.bundle_id)).json().providers[0].accounts[0].id, connection)
  // A bundle's requests are not offered for a single grant, and a single grant cannot take one.
  assert.deepEqual((await b.send('/admin/workspace', undefined, b.owner)).json().requests, [])
  const taken = await b.send(
    '/admin/grants',
    {
      label: 'Taken',
      connection_id: connection,
      operations: ['openai.chat'],
      hours: 1,
      host_request: made.lines[0].pairing_id,
    },
    b.owner,
  )
  assert.equal(taken.statusCode, 403, taken.body)
  b.nothing()

  const code = made.lines[0].device_code
  assert.equal((await b.collect(host, code)).statusCode, 428)
  assert.equal((await b.collect(other, code)).statusCode, 403)
  assert.equal((await b.send('/v1/device/token', { device_code: code })).statusCode, 403)

  const wrong = await b.approve(made.bundle_id, '0'.repeat(64), { openai: connection })
  assert.equal(wrong.statusCode, 409, wrong.body)
  for (const connections of [{}, { openai: connection, openrouter: connection }, { openrouter: connection }])
    assert.equal((await b.approve(made.bundle_id, made.sha256, connections)).statusCode, 422)
  const extra = await b.send(
    '/admin/bundles/' + made.bundle_id + '/approve',
    { shown_sha256: made.sha256, connections: { openai: connection }, hours: 720 },
    b.owner,
  )
  assert.equal(extra.statusCode, 422)
  b.nothing()

  const approved = await b.approve(made.bundle_id, made.sha256, { openai: connection })
  assert.equal(approved.statusCode, 200, approved.body)
  assert.deepEqual(approved.json(), { state: 'approved', grants: 2 })
  assert.equal(b.count('grants'), 2)
  assert.equal(b.count('model_budgets'), 2)
  assert.equal((await b.approve(made.bundle_id, made.sha256, { openai: connection })).statusCode, 409)
  assert.equal(b.count('grants'), 2)

  assert.equal((await b.collect(other, code)).statusCode, 403)
  assert.equal((await b.send('/v1/device/token', { device_code: code })).statusCode, 403)
  const tokens = await b.collect(host, code)
  assert.equal(tokens.statusCode, 200, tokens.body)
  assert.equal((await b.collect(host, code)).statusCode, 400)
  const bearer = 'Bearer ' + tokens.json().access_token
  const who = await host.send('/v1/whoami', undefined, bearer)
  assert.equal(who.json().label, 'writer')
  assert.equal(who.json().host_id, host.id)
  assert.equal((await other.send('/v1/whoami', undefined, bearer)).statusCode, 403)
  const now = (await b.read(made.bundle_id)).json()
  assert.deepEqual(
    now.grants.map((g: { active: boolean; collected: boolean }) => [g.active, g.collected]),
    [
      [true, true],
      [true, false],
    ],
  )

  const stopped = await b.send('/admin/bundles/' + made.bundle_id + '/stop', {}, b.owner)
  assert.deepEqual(stopped.json(), { state: 'stopped', revoked: 2 })
  assert.equal((await host.send('/v1/whoami', undefined, bearer)).statusCode, 401)
  assert.equal((await b.collect(host, made.lines[1].device_code)).statusCode, 400)
  assert.equal((await b.send('/admin/bundles/' + made.bundle_id + '/stop', {}, b.owner)).statusCode, 409)
  const actions = b.db
    .prepare('SELECT action FROM events ORDER BY id')
    .all()
    .map((e) => String(e.action))
  for (const [action, times] of [
    ['Bundle requested', 1],
    ['Bundle approved', 1],
    ['Access granted · bundle ' + made.bundle_id, 2],
    ['Access revoked · bundle ' + made.bundle_id, 2],
    ['Bundle stopped', 1],
  ] as const)
    assert.equal(actions.filter((a) => a === action).length, times, action)
})

test('one failing line creates nothing and is named', async (t) => {
  const b = await broker(t)
  const host = await b.host()
  const openai = await b.connect('openai'),
    router = await b.connect('openrouter')
  const made = await b.ask(host, request(line('writer'), line('editor'), line('reviewer', 'openrouter')))
  assert.equal((await b.send('/admin/connections/' + router, undefined, b.owner, 'DELETE')).statusCode, 200)
  const refused = await b.approve(made.bundle_id, made.sha256, { openai, openrouter: router })
  assert.equal(refused.statusCode, 422, refused.body)
  assert.match(refused.json().detail, /^Line 3 \(reviewer\): /)
  b.nothing()
  assert.equal((await b.read(made.bundle_id)).json().state, 'open')
  assert.equal((await b.collect(host, made.lines[0].device_code)).statusCode, 428)
  assert.equal(
    b.db.prepare("SELECT COUNT(*) AS n FROM events WHERE action LIKE 'Access granted%'").get()!.n,
    0,
  )
  const mixed = await b.approve(made.bundle_id, made.sha256, { openai, openrouter: openai })
  assert.match(mixed.json().detail, /^Line 3 \(reviewer\): .*different service/)
  b.nothing()
  const replacement = await b.connect('openrouter')
  const done = await b.approve(made.bundle_id, made.sha256, { openai, openrouter: replacement })
  assert.equal(done.statusCode, 200, done.body)
  assert.equal(b.count('grants'), 3)
})

test('the approval is for the stored bytes', async (t) => {
  const b = await broker(t)
  const host = await b.host(),
    connection = await b.connect('openai')
  const made = await b.ask(host)
  b.db.exec(`UPDATE grant_bundles SET manifest=replace(manifest,'"calls":200','"calls":9999')`)
  const changed = await b.approve(made.bundle_id, made.sha256, { openai: connection })
  assert.equal(changed.statusCode, 409, changed.body)
  assert.match(changed.json().detail, /not the one you were shown/)
  b.nothing()
})

test('refusing creates nothing and withdraws every code', async (t) => {
  const b = await broker(t)
  const host = await b.host(),
    connection = await b.connect('openai')
  const made = await b.ask(host)
  const refused = await b.send('/admin/bundles/' + made.bundle_id + '/refuse', {}, b.owner)
  assert.equal(refused.statusCode, 200, refused.body)
  assert.equal((await b.read(made.bundle_id)).json().state, 'refused')
  assert.equal((await b.approve(made.bundle_id, made.sha256, { openai: connection })).statusCode, 409)
  assert.equal((await b.collect(host, made.lines[0].device_code)).statusCode, 400)
  assert.equal(b.count('pairs'), 0)
  b.nothing()
})

test('a removed host gets nothing', async (t) => {
  const b = await broker(t)
  const host = await b.host(),
    connection = await b.connect('openai')
  const made = await b.ask(host)
  assert.equal((await b.send('/admin/hosts/' + host.id, undefined, b.owner, 'DELETE')).statusCode, 200)
  assert.equal((await b.read(made.bundle_id)).json().host_removed, true)
  const refused = await b.approve(made.bundle_id, made.sha256, { openai: connection })
  assert.equal(refused.statusCode, 409, refused.body)
  assert.equal((await b.collect(host, made.lines[0].device_code)).statusCode, 403)
  assert.equal((await host.send('/v1/bundles', request())).statusCode, 403)
  b.nothing()
})

test('a bundle ends after a day', async (t) => {
  const b = await broker(t)
  const host = await b.host(),
    connection = await b.connect('openai')
  const made = await b.ask(host)
  const real = Date.now.bind(Date)
  let ahead = 23 * 3600000
  t.mock.method(Date, 'now', () => real() + ahead)
  // Long after a single pairing request would have ended, this one still waits.
  assert.equal((await b.collect(host, made.lines[0].device_code)).statusCode, 428)
  ahead = 25 * 3600000
  const owner = await b.login()
  assert.equal((await b.read(made.bundle_id, owner)).json().state, 'expired')
  const late = await b.approve(made.bundle_id, made.sha256, { openai: connection }, owner)
  assert.equal(late.statusCode, 409, late.body)
  assert.match(late.json().detail, /expired/)
  assert.equal((await b.collect(host, made.lines[0].device_code)).statusCode, 400)
  b.nothing()
})

test('only an enrolled host asks, once for each proof, and only three wait at a time', async (t) => {
  const b = await broker(t)
  assert.equal((await b.send('/v1/bundles', request())).statusCode, 403)
  assert.equal((await b.send('/v1/bundles', request(), b.owner)).statusCode, 403)
  const host = await b.host(),
    other = await b.host('other runner')
  assert.equal((await b.send('/v1/bundles', request(), b.owner)).statusCode, 403)
  const body = request(),
    headers = host.headers('/v1/bundles', body)
  const first = await b.send('/v1/bundles', body, headers)
  assert.equal(first.statusCode, 200, first.body)
  assert.equal((await b.send('/v1/bundles', body, headers)).statusCode, 403)
  // A proof for one body does not carry another.
  assert.equal(
    (await b.send('/v1/bundles', request(line('other')), host.headers('/v1/bundles', body))).statusCode,
    403,
  )
  await b.ask(host)
  await b.ask(host)
  const full = await host.send('/v1/bundles', request())
  assert.equal(full.statusCode, 409, full.body)
  await b.ask(other)
  assert.equal(
    (await b.send('/admin/bundles/' + first.json().bundle_id + '/refuse', {}, b.owner)).statusCode,
    200,
  )
  await b.ask(host)
  assert.equal(b.count('grant_bundles'), 5)
})

test('requests are strict, and hold at most a hundred lines', async (t) => {
  const b = await broker(t)
  const host = await b.host()
  const base = line('writer')
  const lease = base.model_lease
  const bad: [string, object][] = [
    ['unknown field', { ...request(), approve: true }],
    ['unknown line field', request({ ...base, connection_id: 'con_example' })],
    ['unknown lease field', request({ ...base, model_lease: { ...lease, extra: 1 } })],
    ['no tariff', request({ ...base, model_lease: { model: 'm', calls: 1, max_tokens: 1 } })],
    ['unknown tariff field', request({ ...base, model_lease: { ...lease, tariff: { ...lease.tariff, extra: 1 } } })],
    [
      'usage mapping',
      request({
        ...base,
        model_lease: {
          ...lease,
          tariff: { ...lease.tariff, mapping: { prompt: 'a', completion: 'b' } },
        },
      }),
    ],
    ['hidden characters', request({ ...base, label: 'writer‮' })],
    ['two lines in a note', { ...request(), note: 'one\ntwo' }],
    ['unknown provider', request({ ...base, provider: 'toString' })],
    ['foreign action', request({ ...base, operations: ['openai.chat', 'github.user.get'] })],
    ['lease without chat', request({ ...base, operations: ['openai.models'] })],
    ['drafts without a draft action', request({ ...base, draft_limit: 1 })],
    ['no lines', { name: 'Empty', lines: [] }],
    ['too many lines', request(...Array.from({ length: 101 }, (_, i) => line('agent-' + i)))],
  ]
  for (const [what, body] of bad) {
    const res = await host.send('/v1/bundles', body)
    assert.equal(res.statusCode, what === 'drafts without a draft action' ? 403 : 422, what + ' ' + res.body)
  }
  assert.equal(b.count('grant_bundles'), 0)
  assert.equal(b.count('pairs'), 0)
  const full = await b.ask(host, request(...Array.from({ length: 100 }, (_, i) => line('agent-' + i))))
  assert.equal(full.lines.length, 100)
})

test('only the owner, in that workspace, reads or decides', async (t) => {
  const b = await broker(t)
  const host = await b.host(),
    connection = await b.connect('openai')
  const made = await b.ask(host)
  assert.equal((await b.send('/admin/bundles/' + made.bundle_id)).statusCode, 401)
  const member = await b.login(
    (await b.send('/admin/members', { label: 'Example editor', role: 'editor' }, b.owner)).json().token,
  )
  assert.equal((await b.read(made.bundle_id, member)).statusCode, 403)
  assert.equal((await b.approve(made.bundle_id, made.sha256, { openai: connection }, member)).statusCode, 403)
  for (const path of ['refuse', 'stop'])
    assert.equal((await b.send('/admin/bundles/' + made.bundle_id + '/' + path, {}, member)).statusCode, 403)
  const second = (await b.send('/admin/workspaces', { label: 'Second' }, b.owner)).json()
  await b.send('/admin/switch', second, b.owner)
  assert.equal((await b.read(made.bundle_id)).statusCode, 404)
  assert.equal((await b.approve(made.bundle_id, made.sha256, { openai: connection })).statusCode, 404)
  b.nothing()
})

test('with a passkey, one approval covers exactly this hash and these accounts', async (t) => {
  const b = await broker(t)
  const host = await b.host()
  const first = await b.connect('openai'),
    second = await b.connect('openai')
  const made = await b.ask(host)
  const key = authenticator()
  b.db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(key.id, 'owner', 'handle', key.cose, 0, 'fixture')
  const url = '/admin/bundles/' + made.bundle_id + '/approve'
  const body = (connection: string) => ({ shown_sha256: made.sha256, connections: { openai: connection } })
  async function proof() {
    const asked = await b.send(url, body(first), b.owner)
    assert.equal(asked.statusCode, 428, asked.body)
    const { id, options } = asked.json().approval
    const response = await b.send(
      '/profile/passkeys/approve',
      { id, response: key.assert(options.challenge) },
      b.owner,
    )
    assert.equal(response.statusCode, 200, response.body)
    return String(response.json().proof)
  }
  const moved = await b.send(url, body(second), { ...b.owner, 'openpassword-approval': await proof() })
  assert.equal(moved.statusCode, 403, moved.body)
  b.nothing()
  const done = await b.send(url, body(first), { ...b.owner, 'openpassword-approval': await proof() })
  assert.equal(done.statusCode, 200, done.body)
  assert.equal(b.count('grants'), 2)
})

test('a line supplies a missing length limit unless it says otherwise, and the stored bytes say which', async (t) => {
  const b = await broker(t)
  const host = await b.host(),
    connection = await b.connect('openai')
  const off = line('reviewer')
  const made = await b.ask(
    host,
    request(line('writer'), { ...off, model_lease: { ...off.model_lease, add_missing_limit: false } }),
  )
  const view = (await b.read(made.bundle_id)).json()
  assert.deepEqual(
    view.manifest.lines.map((l: { model_lease: { add_missing_limit: boolean } }) => l.model_lease.add_missing_limit),
    [true, false],
  )
  assert.equal((await b.approve(made.bundle_id, made.sha256, { openai: connection })).statusCode, 200)
  assert.deepEqual(
    b.db
      .prepare('SELECT g.label FROM model_lease_defaults d JOIN grants g ON g.id=d.grant_id')
      .all()
      .map((g) => g.label),
    ['writer'],
  )
})
