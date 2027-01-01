import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { httpApis } from '../server/http-api.ts'
import { httpApiCalls, ANSWER_MAX } from '../server/http-api-calls.ts'

async function broker(t: TestContext, file = ':memory:', existing?: string) {
  const api = Fastify(),
    db = new DatabaseSync(file),
    events: string[] = [],
    sent: { url: string; init: RequestInit }[] = []
  const close = async () => {
    if (!db.isOpen) return
    await api.close()
    db.close()
  }
  t.after(close)
  if (!existing) db.exec(`CREATE TABLE grants(id TEXT PRIMARY KEY,tenant TEXT,label TEXT,active INTEGER);
    CREATE TABLE host_grants(grant_id TEXT,host TEXT); CREATE TABLE cli_hosts(id TEXT,revoked INTEGER);
    INSERT INTO grants VALUES('grant-1','team','Builder',1),('grant-loose','team','Copied',1);
    INSERT INTO host_grants VALUES('grant-1','host-1'); INSERT INTO cli_hosts VALUES('host-1',0)`)
  const state = {
    paused: false,
    grant: 'grant-1',
    // What happens while the destination is being resolved.
    resolving: () => {},
    answer: async (): Promise<Response> => new Response('{"ok":true}', { headers: { 'content-type': 'application/json', 'set-cookie': 'a=b' } }),
  }
  const deps = {
    session: () => ({ tenant: 'team', role: 'owner' }),
    seal: (value: unknown, context: string) => JSON.stringify({ context, value }),
    open: (value: string, context: string) => {
      const held = JSON.parse(value)
      assert.equal(held.context, context)
      return held.value
    },
    event: (_tenant: string, action: string) => void events.push(action),
    tx: <T>(f: () => T) => f(),
  }
  httpApis(api, db, deps)
  const { pending } = httpApiCalls(api, db, {
    ...deps,
    grant: () => ({ ...(db.prepare('SELECT * FROM grants WHERE id=?').get(state.grant) as object) }),
    paused: () => state.paused,
    outbound: async (url, init, still) => {
      state.resolving()
      still()
      sent.push({ url: url.href, init })
      return state.answer()
    },
  })
  const post = (url: string, payload: object) => api.inject({ method: 'POST', url, payload })
  const { id } = existing ? { id: existing } : (
    await post('/admin/apis', {
      label: 'Cloud',
      origin: 'https://api.example.com',
      auth: { type: 'bearer' },
      secret: 'tok-secret-123',
      rules: [
        { method: 'GET', path: '/v1/**', mode: 'allow' },
        { method: 'POST', path: '/v1/servers/*/reboot', mode: 'ask' },
      ],
    })
  ).json()
  const calls = '/v1/apis/' + id + '/calls'
  const allow = (grant_ids: string[]) => post('/admin/apis/' + id + '/grants', { grant_ids })
  const reboot = { method: 'POST', path: '/v1/servers/7/reboot', body: '{}', idempotency_key: 'k1', reason: 'Restart the stuck build server' }
  return { api, db, id, close, post, calls, allow, reboot, sent, events, state, pending: () => pending('team') }
}

test('a granted agent gets an allowed call, with the key attached by the broker only', async (t) => {
  const b = await broker(t)
  const read = { method: 'GET', path: '/v1/servers', query: 'page=2', idempotency_key: 'a' }
  assert.equal((await b.post(b.calls, read)).statusCode, 403)
  assert.equal((await b.allow(['grant-loose'])).statusCode, 409)
  assert.equal((await b.allow(['grant-1'])).statusCode, 200)
  const answer = await b.post(b.calls, read)
  assert.equal(answer.json().state, 'answered')
  assert.equal(Buffer.from(answer.json().body, 'base64').toString(), '{"ok":true}')
  assert.deepEqual(Object.keys(answer.json().headers), ['content-type'])
  assert.doesNotMatch(answer.body, /tok-secret-123/)
  assert.equal(b.sent[0].url, 'https://api.example.com/v1/servers?page=2')
  assert.equal(new Headers(b.sent[0].init.headers).get('authorization'), 'Bearer tok-secret-123')
  assert.equal(b.sent[0].init.redirect, 'manual')
  // The same key again is the same call: nothing is sent twice.
  assert.equal((await b.post(b.calls, read)).json().state, 'answered')
  assert.equal((await b.post(b.calls, { ...read, query: 'page=3' })).statusCode, 409)
  assert.equal(b.sent.length, 1)
  assert.equal((await b.api.inject('/v1/apis')).json()[0].id, b.id)
})

test('what no rule allows, a second credential and another spelling are never sent', async (t) => {
  const b = await broker(t)
  await b.allow(['grant-1'])
  for (const [bad, status] of [
    [{ method: 'DELETE', path: '/v1/servers' }, 403],
    [{ method: 'GET', path: '/v1/../admin' }, 403],
    [{ method: 'GET', path: '/v2/x' }, 403],
    [{ method: 'GET', path: '/v1/x', headers: { authorization: 'Bearer x' } }, 500],
    [{ method: 'GET', path: '/v1/x', query: 'a=1#b' }, 500],
  ] as const)
    assert.ok((await b.post(b.calls, { ...bad, idempotency_key: 'x' })).statusCode >= 400, JSON.stringify(bad) + status)
  // A query the URL would rewrite is refused rather than sent as something other than what was asked.
  for (const query of ["q='x'", 'q="x"'])
    assert.ok((await b.post(b.calls, { method: 'GET', path: '/v1/x', query, idempotency_key: 'q' })).statusCode >= 400, query)
  b.state.grant = 'grant-loose'
  assert.equal((await b.post(b.calls, { method: 'GET', path: '/v1/x', idempotency_key: 'y' })).statusCode, 403)
  b.state.grant = 'grant-1'
  b.state.paused = true
  assert.equal((await b.post(b.calls, { method: 'GET', path: '/v1/x', idempotency_key: 'z' })).statusCode, 403)
  assert.equal(b.sent.length, 0)
})

test('a call the rules ask about waits for the owner, then is sent once', async (t) => {
  const b = await broker(t)
  await b.allow(['grant-1'])
  assert.equal((await b.post(b.calls, { ...b.reboot, reason: 'test' })).statusCode, 400)
  assert.equal((await b.post(b.calls, b.reboot)).statusCode, 202)
  assert.equal(b.sent.length, 0)
  const [waiting] = b.pending()
  assert.deepEqual([waiting.agent, waiting.method, waiting.path, waiting.body, waiting.reason], ['Builder', 'POST', b.reboot.path, '{}', b.reboot.reason])
  assert.equal((await b.post('/admin/apis/calls/' + waiting.id + '/approve', { shown_sha256: '0'.repeat(64) })).statusCode, 409)
  assert.equal((await b.post('/admin/apis/calls/' + waiting.id + '/approve', { shown_sha256: waiting.hash })).statusCode, 200)
  assert.equal((await b.post(b.calls, b.reboot)).json().state, 'answered')
  assert.equal((await b.post(b.calls, b.reboot)).json().state, 'answered')
  assert.equal(b.sent.length, 1)
  const denied = { ...b.reboot, idempotency_key: 'k2' }
  await b.post(b.calls, denied)
  const [next] = b.pending()
  await b.post('/admin/apis/calls/' + next.id + '/deny', { shown_sha256: next.hash })
  assert.equal((await b.post(b.calls, denied)).json().state, 'denied')
  assert.equal(b.sent.length, 1)
})

test('an answer that repeats the key or runs too long is withheld, and a lost one is not resent', async (t) => {
  const b = await broker(t)
  await b.allow(['grant-1'])
  const get = (idempotency_key: string) => b.post(b.calls, { method: 'GET', path: '/v1/x', idempotency_key })
  b.state.answer = async () => new Response('you sent Bearer tok-secret-123')
  let answer = await get('1')
  assert.equal(answer.json().withheld, 'The answer repeated the key')
  assert.doesNotMatch(answer.body, /tok-secret-123/)
  b.state.answer = async () => new Response('x'.repeat(ANSWER_MAX + 1))
  assert.match((await get('2')).json().withheld, /larger/)
  b.state.answer = async () => {
    throw Error('reset')
  }
  assert.equal((await get('3')).json().state, 'unknown')
  assert.equal((await get('3')).json().state, 'unknown')
  assert.equal(b.sent.length, 3)
})

test('access, the pause and the API are read again after the address is resolved', async (t) => {
  for (const change of [
    (b: Awaited<ReturnType<typeof broker>>) => (b.state.paused = true),
    (b: Awaited<ReturnType<typeof broker>>) => b.db.exec('DELETE FROM http_api_grants'),
    (b: Awaited<ReturnType<typeof broker>>) => b.db.exec('UPDATE grants SET id=id||id'),
    (b: Awaited<ReturnType<typeof broker>>) => b.db.exec('UPDATE http_apis SET revision=revision+1'),
  ]) {
    const b = await broker(t)
    await b.allow(['grant-1'])
    b.state.resolving = () => void change(b)
    const get = { method: 'GET', path: '/v1/x', idempotency_key: 'late' }
    assert.ok((await b.post(b.calls, get)).statusCode >= 400, String(change))
    assert.equal(b.sent.length, 0, String(change))
    assert.equal(b.db.prepare('SELECT state FROM http_api_calls').get()!.state, 'refused')
  }
})

test('the key header and an agent header never collide, and a header is sent as read', async (t) => {
  const b = await broker(t)
  await b.allow(['grant-1'])
  const made = { label: 'Odd', origin: 'https://odd.example.com', auth: { type: 'header', name: 'Accept' }, secret: 's', rules: [] }
  assert.notEqual((await b.post('/admin/apis', made)).statusCode, 200)
  for (const [n, accept] of [' text/plain', 'text/plain '].entries())
    assert.ok((await b.post(b.calls, { method: 'GET', path: '/v1/x', headers: { accept }, idempotency_key: 'h' + n })).statusCode >= 400)
  // One connected before the rule is refused at the call.
  b.db.prepare('UPDATE http_apis SET auth=?').run(JSON.stringify({ type: 'header', name: 'Content-Type' }))
  assert.equal((await b.post(b.calls, { method: 'GET', path: '/v1/x', idempotency_key: 'old' })).statusCode, 409)
  assert.equal(b.sent.length, 0)
})

test('a key with quotes is found in a returned header', async (t) => {
  const b = await broker(t)
  await b.allow(['grant-1'])
  const secret = 'a"b\\c-secret'
  assert.equal((await b.post('/admin/apis/' + b.id, { secret })).statusCode, 200)
  b.state.answer = async () => new Response('', { headers: { etag: secret } })
  const answer = await b.post(b.calls, { method: 'GET', path: '/v1/x', idempotency_key: 'q' })
  assert.equal(answer.json().withheld, 'The answer repeated the key')
})


test('explicit caller keys survive reopening, including interrupted sends', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'op-retry-'))
  const file = join(dir, 'calls.sqlite')
  try {
    const b = await broker(t, file)
    await b.allow(['grant-1'])
    const request = { method: 'GET', path: '/v1/servers', idempotency_key: 'caller-1' }
    const answer = (await b.post(b.calls, request)).json()
    assert.equal(answer.state, 'answered')
    const interrupted = { ...request, idempotency_key: 'caller-2' }
    await b.post(b.calls, interrupted)
    b.db.exec("UPDATE http_api_calls SET state='sending',status=NULL WHERE idem='caller-2'")
    await b.close()
    const reopened = await broker(t, file, b.id)
    const repeated = (await reopened.post(b.calls, request)).json()
    assert.equal(repeated.call_id, answer.call_id)
    assert.equal(repeated.state, 'answered')
    assert.equal(repeated.body, undefined)
    assert.equal((await reopened.post(b.calls, interrupted)).json().state, 'unknown')
    assert.equal((await reopened.post(b.calls, { ...request, path: '/v1/other' })).statusCode, 409)
    assert.equal(reopened.sent.length, 0)
    await reopened.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
