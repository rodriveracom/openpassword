import test from 'node:test'
import { request } from 'node:http'
import assert from 'node:assert/strict'
import { serveApiProxy } from '../packages/cli/api-proxy.ts'

const api = 'api_0b9d7c1e-0000-4000-8000-000000000001'
const key = 'opx_example'
const answered = (text: string, status = 200) => ({
  state: 'answered',
  status,
  headers: { 'content-type': 'application/json' },
  body: Buffer.from(text).toString('base64'),
})

test('a program that changes its base address makes the brokered call, once', async (t) => {
  const sent: any[] = []
  const trace: string[] = []
  let notify = (_: string) => {}
  const phase = (wanted: string) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Missing ' + wanted + ' after ' + trace.join(','))), 5000)
    notify = event => {
      if (event === wanted) { clearTimeout(timer); resolve() }
    }
  })
  let answers: unknown[] = [],
    base = ''
  serveApiProxy(
    { port: 0, bind: '127.0.0.1', names: [] },
    key,
    (bound) => {
      base = 'http://127.0.0.1:' + bound
      return () => {}
    },
    api,
    async (path, call: any) => {
      sent.push([path, call])
      const next = answers.shift()
      if (next instanceof Error) throw next
      return next
    },
    { wait: async () => {}, patience: 0, trace: e => { trace.push(e); notify(e) } },
  )
  while (!base) await new Promise((done) => setTimeout(done, 20))
  t.after(() => process.emit('SIGTERM'))
  const ask = (path: string, init: RequestInit = {}) =>
    fetch(base + path, { ...init, headers: { authorization: 'Bearer ' + key, ...(init.headers as Record<string, string>) } })

  assert.equal((await fetch(base + '/v1/servers')).status, 401)
  assert.equal(sent.length, 0)

  answers = [answered('{"id":7}', 201)]
  const made = await ask('/v1/servers?dry_run=false', {
    method: 'POST',
    body: '{"name":"a"}',
    headers: { 'content-type': 'application/json', 'openpassword-reason': 'a second server', 'x-secret': 'stays here' },
  })
  assert.equal(made.status, 201)
  assert.equal(await made.text(), '{"id":7}')
  const [path, call] = sent[0]
  assert.equal(path, '/v1/apis/' + api + '/calls')
  const { idempotency_key, ...rest } = call
  assert.deepEqual(rest, {
    method: 'POST',
    path: '/v1/servers',
    query: 'dry_run=false',
    headers: { 'content-type': 'application/json', accept: '*/*' },
    body: '{"name":"a"}',
    reason: 'a second server',
  })
  assert.ok(idempotency_key)

  // Waiting, then a lost answer: the same request keeps its key until it is answered, and then a new one is taken.
  answers = [{ state: 'pending' }, Error('connection lost'), answered('ok'), answered('ok')]
  const post = () => ask('/v1/restart', { method: 'POST' })
  const waiting = await post()
  assert.equal(waiting.status, 409)
  assert.equal(waiting.headers.get('retry-after'), '30')
  assert.equal((await post()).status, 502)
  assert.equal((await post()).status, 200)
  assert.equal((await post()).status, 200)
  const keys = sent.slice(1).map(([, asked]) => asked.idempotency_key)
  assert.equal(new Set(keys.slice(0, 3)).size, 1)
  assert.notEqual(keys[3], keys[0])

  // A failed downstream write must retain the key even after the upstream answered.
  answers = [{ ...answered('ok'), headers: { 'x-invalid': 'bad\nheader' } }, answered('ok')]
  assert.equal((await post()).status, 502)
  assert.equal((await post()).status, 200)
  assert.equal(sent.at(-1)[1].idempotency_key, sent.at(-2)[1].idempotency_key)

  // A call that may have been made is not made again by a retry.
  answers = [{ state: 'unknown' }, { state: 'unknown' }]
  assert.equal((await ask('/v1/pay', { method: 'POST' })).status, 502)
  assert.equal((await ask('/v1/pay', { method: 'POST' })).status, 502)
  assert.equal(sent.at(-1)[1].idempotency_key, sent.at(-2)[1].idempotency_key)

  // A program that gives up before the first answer, and tries again while it is still coming and after it.
  let release!: (answer: unknown) => void
  answers = [new Promise((done) => (release = done)), { state: 'answered', status: 201 }]
  const start = sent.length
  trace.length = 0
  const first = request(base + '/v1/servers', {
    method: 'POST', agent: false, headers: { authorization: 'Bearer ' + key, accept: '*/*' },
  })
  first.on('error', () => {})
  first.end()
  const deadline = Date.now() + 5000
  while (sent.length === start && Date.now() < deadline) await new Promise(done => setImmediate(done))
  assert.equal(sent.length, start + 1)
  assert.equal((await ask('/v1/servers', { method: 'POST' })).status, 409)
  const closed = phase('closed')
  first.destroy()
  await closed
  const released = phase('released')
  release(answered('made', 201))
  await released
  assert.deepEqual(trace, ['busy', 'closed', 'released'])
  const again = await ask('/v1/servers', { method: 'POST' })
  assert.equal(again.status, 502)
  assert.match(await again.text(), /already made/)
  assert.equal(sent.length, start + 2)
  assert.equal(sent[start][1].idempotency_key, sent[start + 1][1].idempotency_key)

  // A request with its own key, answered or refused, leaves the key of the same waiting request without one.
  for (const reply of [answered('mine'), Object.assign(Error('refused'), { status: 403 })]) {
    const path = reply instanceof Error ? '/v1/b' : '/v1/a'
    answers = [{ state: 'pending' }, reply, { state: 'pending' }]
    const from: number = sent.length
    await ask(path, { method: 'POST' })
    await ask(path, { method: 'POST', headers: { 'idempotency-key': 'own' } })
    await ask(path, { method: 'POST' })
    assert.equal(sent[from + 1][1].idempotency_key, 'own')
    assert.equal(sent[from + 2][1].idempotency_key, sent[from][1].idempotency_key)
  }

  // A refusal between attempts says nothing about an earlier one whose outcome is open: the key stays.
  const paused = () => Object.assign(Error('Access is paused'), { status: 403 })
  for (const [path, open] of [['/v1/lost', Error('connection lost')], ['/v1/held', { state: 'pending' }]] as const) {
    answers = [open, paused(), answered('ok')]
    const from: number = sent.length
    await ask(path, { method: 'POST' })
    assert.equal((await ask(path, { method: 'POST' })).status, 403)
    assert.equal((await ask(path, { method: 'POST' })).status, 200)
    assert.equal(new Set(sent.slice(from).map(([, asked]) => asked.idempotency_key)).size, 1)
  }
  // A refusal of a call never attempted before leaves nothing to remember.
  answers = [paused(), answered('ok')]
  await ask('/v1/fresh', { method: 'POST' })
  await ask('/v1/fresh', { method: 'POST' })
  assert.notEqual(sent.at(-1)[1].idempotency_key, sent.at(-2)[1].idempotency_key)

  answers = [Object.assign(Error('No rule allows this call'), { status: 403 })]
  const refused = await ask('/v1/other')
  assert.equal(refused.status, 403)
  assert.match(await refused.text(), /No rule allows/)

  const before = sent.length
  assert.equal((await ask('/v1/x', { method: 'POST', body: new Uint8Array([0x61, 0xff]) })).status, 400)
  assert.equal(sent.length, before)
})
