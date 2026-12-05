// The built CLI's loopback proxy in front of a broker with a counted mock provider, signing through the real bridge.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { request } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { hostProof } from '../packages/client/host-proof.ts'

const chatModel = 'example-model'
const vectorModel = 'text-embedding-3-large'
const encoded = Buffer.alloc(12288, 7).toString('base64')
const frames = 'data: {"choices":[]}\n\ndata: {"usage":{"prompt_tokens":2,"completion_tokens":3}}\n\ndata: [DONE]\n\n'
const line = (label: string, budget: number, model = chatModel) => ({
  label,
  provider: 'openai',
  operations: ['openai.chat'],
  hours: 1,
  model_lease: {
    model,
    calls: 100,
    max_tokens: model === vectorModel ? 1 : 50,
    tariff: {
      budget_micro_usd: budget,
      input: 1000000,
      ...(model === vectorModel ? { kind: 'embedding' } : { output: 2000000 }),
      source: 'https://example.com/pricing',
      as_of: '2026-12-04',
    },
  },
})

test('an unmodified client uses a host-bound grant through the loopback proxy', { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-proxy-')),
    socket = join(dir, 'host.sock')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const probe = createServer()
  const listen = once(probe, 'listening')
  probe.listen(socket)
  try {
    await listen
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('Unix sockets denied by the execution environment')
      return
    }
    throw e
  }
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  const portProbe = createServer()
  portProbe.listen(0, '127.0.0.1')
  await once(portProbe, 'listening')
  const port = (portProbe.address() as { port: number }).port
  await new Promise<void>((resolve) => portProbe.close(() => resolve()))
  const origin = 'http://127.0.0.1:' + port
  const upstream: { url: string; body: string; authorization: string | null }[] = []
  const api = service(dir, origin, async (url, init) => {
    const body = String(init?.body)
    upstream.push({
      url: String(url),
      body,
      authorization: new Headers(init?.headers).get('authorization'),
    })
    if (String(url).endsWith('/embeddings'))
      return Response.json({
        data: [{ index: 0, embedding: encoded }],
        usage: { prompt_tokens: 3, total_tokens: 3 },
      })
    if (JSON.parse(body).stream)
      return new Response(frames, { headers: { 'content-type': 'text/event-stream' } })
    return Response.json({
      choices: [{ message: { role: 'assistant', content: 'Hello' } }],
      usage: { prompt_tokens: 2, completion_tokens: 3 },
    })
  })
  await api.listen({ port, host: '127.0.0.1' })
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  const children: ChildProcess[] = []
  t.after(async () => {
    for (const child of children) child.kill()
    db.close()
    await api.close()
  })
  const env = { ...process.env, HOME: dir, OPENPASSWORD_BROKER: origin, OPENPASSWORD_HOST_SOCKET: socket }
  const cli = (agent: string, ...args: string[]) => {
    const child = spawn(process.execPath, ['packages/cli/dist/index.js', ...args], {
      env: { ...env, OPENPASSWORD_AGENT: agent },
    })
    children.push(child)
    return child
  }
  async function run(agent: string, args: string[], input = '') {
    const child = cli(agent, ...args)
    let error = ''
    child.stderr.on('data', (part) => (error += part))
    const done = once(child, 'close')
    child.stdin.end(input)
    assert.equal((await done)[0], 0, args.join(' ') + ' ' + error)
  }
  const post = (url: string, payload: object, cookie = '') =>
    api.inject({ method: 'POST', url, payload, headers: { cookie } })
  const cookie = String(
    (await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') }))
      .headers['set-cookie'],
  ).split(';')[0]
  const { ticket } = (await post('/admin/hosts', { label: 'example runner' }, cookie)).json()
  await run('', ['host', 'connect'], ticket + '\n')
  const bridge = cli('', 'host', 'serve')
  await once(bridge.stderr, 'data')
  const file = join(dir, 'bundle.json')
  writeFileSync(
    file,
    JSON.stringify({
      name: 'Example proxy',
      lines: [line('writer', 10000000), line('poor', 10), line('vectors', 10000000, vectorModel)],
    }),
  )
  const codes = join(dir, 'codes')
  await run('', ['bundle', 'submit', file, codes])
  const index = JSON.parse(readFileSync(join(codes, 'bundle.json'), 'utf8'))
  const connection = (
    await post(
      '/admin/connections',
      { provider: 'openai', label: 'Models', external_identity: 'example', secret: 'synthetic-key' },
      cookie,
    )
  ).json().connection_id
  const approved = await post(
    '/admin/bundles/' + index.bundle_id + '/approve',
    { shown_sha256: index.sha256, connections: { openai: connection } },
    cookie,
  )
  assert.equal(approved.statusCode, 200, approved.body)
  for (const [i, agent] of ['writer', 'poor', 'vectors'].entries())
    await run(agent, ['bundle', 'collect'], readFileSync(join(codes, 'line-00' + (i + 1) + '.code'), 'utf8'))

  async function proxy(agent: string) {
    const child = cli(agent, 'host', 'proxy')
    let said = ''
    child.stderr.on('data', (part) => (said += part))
    const [first] = await once(child.stdout, 'data')
    const base = new URL(String(first).trim())
    assert.equal(base.hostname, '127.0.0.1')
    assert.equal(base.pathname, '/v1')
    while (!said.includes('.key')) await once(child.stderr, 'data')
    const keyFile = said.match(/API key for this proxy is in (.+)/)![1].trim()
    assert.equal(statSync(keyFile).mode & 0o777, 0o600)
    const own = 'Bearer ' + readFileSync(keyFile, 'utf8').trim()
    assert.ok(!said.includes(own.slice(7)))
    return (method: string, path: string, body = '', headers: Record<string, string> = {}) =>
      new Promise<{ status: number; type: string; text: string }>((resolve, reject) => {
        const sent = { authorization: own, ...headers }
        const req = request({ host: '127.0.0.1', port: base.port, method, path, headers: sent }, (res) => {
          let text = ''
          res.on('data', (part) => (text += part))
          res.on('end', () =>
            resolve({ status: res.statusCode!, type: String(res.headers['content-type']), text }),
          )
          res.on('error', reject)
        })
        req.on('error', reject)
        req.end(body)
      })
  }
  const writer = await proxy('writer')
  const body = `{ "messages":[{"role":"user","content":"caf\\u00e9 é"}],  "model":"${chatModel}", "max_completion_tokens":5 }`
  // Reaching the port is not enough: without this proxy's key nothing is sent anywhere.
  for (const authorization of ['', 'Bearer not-the-key', 'Bearer synthetic-key'])
    assert.equal(
      (await writer('POST', '/v1/chat/completions', body, { authorization })).status,
      401,
      authorization,
    )
  assert.equal(upstream.length, 0)
  // What else the caller claims to be counts for nothing.
  const first = await writer('POST', '/v1/chat/completions', body, {
    'content-type': 'application/json',
    'openpassword-host': 'not-a-real-proof',
    'openpassword-protocol-version': '9',
    'idempotency-key': 'once',
  })
  assert.equal(first.status, 200, first.text)
  assert.equal(JSON.parse(first.text).choices[0].message.content, 'Hello')
  assert.equal(upstream.length, 1)
  assert.equal(upstream[0].body, body)
  assert.equal(upstream[0].authorization, 'Bearer synthetic-key')
  // The key travels, so a repeat is refused by the broker.
  assert.equal((await writer('POST', '/v1/chat/completions', body, { 'idempotency-key': 'once' })).status, 409)

  const listed = await writer('GET', '/v1/models')
  assert.equal(listed.status, 200, listed.text)
  assert.equal(JSON.parse(listed.text).data[0].id, chatModel)
  const streamed = await writer(
    'POST',
    '/v1/chat/completions',
    JSON.stringify({ model: chatModel, messages: [{ role: 'user', content: 'Hi' }], stream: true }),
  )
  assert.equal(streamed.status, 200, streamed.text)
  assert.match(streamed.type, /^text\/event-stream/)
  assert.equal(streamed.text, frames)

  const before = upstream.length
  for (const [method, path] of [
    ['GET', '/v1/whoami'],
    ['POST', '/v1/device/revoke'],
    ['GET', '/v1/chat/completions'],
    ['POST', '/v1/chat/completions?grant=poor'],
    ['GET', '/v1/../health'],
  ])
    assert.equal((await writer(method, path, method === 'POST' ? '{}' : '')).status, 404, path)
  assert.equal((await writer('GET', '/v1/models', '', { host: 'proxy.example.com' })).status, 403)
  assert.equal((await writer('GET', '/v1/models', '', { origin: 'https://example.com' })).status, 403)
  assert.equal((await writer('POST', '/v1/chat/completions', '{')).status, 400)
  assert.equal((await writer('POST', '/v1/chat/completions', ' '.repeat(1048577))).status, 413)
  assert.equal(upstream.length, before)

  const vectors = await proxy('vectors')
  const ids = `{"model":"${vectorModel}", "input":[[1,2,3]], "encoding_format":"base64"}`
  const embedded = await vectors('POST', '/v1/embeddings', ids)
  assert.equal(embedded.status, 200, embedded.text)
  assert.equal(upstream.at(-1)!.body, ids)

  const poor = await proxy('poor')
  const spent = upstream.length
  const refused = await poor('POST', '/v1/chat/completions', body)
  assert.equal(refused.status, 402, refused.text)
  assert.equal(JSON.parse(refused.text).detail, 'Model budget exhausted')
  assert.equal(upstream.length, spent)

  // The broker itself, with a proof from the same bridge: good once, for exactly what it covers.
  const profiles = new DatabaseSync(join(dir, '.config/openpassword/devices.sqlite'))
  t.after(() => profiles.close())
  const key = JSON.stringify([origin, 'writer'])
  const stored = () =>
    JSON.parse(String(profiles.prepare('SELECT tokens FROM identities WHERE origin=?').get(key)!.tokens))
  const authorization = 'Bearer ' + stored().access_token
  process.env.OPENPASSWORD_HOST_SOCKET = socket
  const prove = () =>
    hostProof(origin, 'POST', '/v1/chat/completions', authorization, JSON.stringify(JSON.parse(body)))
  const direct = async (proof: Record<string, string>, sent = body, path = '/v1/chat/completions') =>
    (
      await fetch(origin + path, {
        method: 'POST',
        headers: { ...proof, authorization, 'content-type': 'application/json' },
        body: sent,
      })
    ).status
  try {
    const proof = await prove()
    assert.equal(await direct(proof), 200)
    const count = upstream.length
    assert.equal(await direct(proof), 403)
    assert.equal(await direct(await prove(), body.replace('"max_completion_tokens":5', '"max_completion_tokens":6')), 403)
    assert.equal(await direct(await prove(), body, '/v1/embeddings'), 403)
    assert.equal(await direct({}), 403)
    assert.equal(upstream.length, count)
  } finally {
    delete process.env.OPENPASSWORD_HOST_SOCKET
  }

  // An access token near its end is renewed, once, however many requests wait for it.
  const old = stored()
  profiles
    .prepare('UPDATE identities SET tokens=? WHERE origin=?')
    .run(JSON.stringify({ ...old, access_expires_at: new Date(0).toISOString() }), key)
  const together = await Promise.all([1, 2, 3].map(() => writer('GET', '/v1/models')))
  assert.deepEqual(together.map((r) => r.status), [200, 200, 200])
  assert.notEqual(stored().access_token, old.access_token)

  const grants = (await api.inject({ url: '/admin/bundles/' + index.bundle_id, headers: { cookie } })).json().grants
  assert.equal(
    (await api.inject({ method: 'DELETE', url: '/admin/grants/' + grants[0].grant_id, headers: { cookie } })).statusCode,
    200,
  )
  const count = upstream.length
  assert.equal((await writer('POST', '/v1/chat/completions', body)).status, 401)
  // Expired: the broker refuses the token it holds, and will not renew it.
  db.prepare('UPDATE grants SET expires=1 WHERE id=?').run(grants[2].grant_id)
  assert.equal((await vectors('POST', '/v1/embeddings', ids)).status, 401)
  const vectorKey = JSON.stringify([origin, 'vectors'])
  const held = JSON.parse(
    String(profiles.prepare('SELECT tokens FROM identities WHERE origin=?').get(vectorKey)!.tokens),
  )
  profiles
    .prepare('UPDATE identities SET tokens=? WHERE origin=?')
    .run(JSON.stringify({ ...held, access_expires_at: new Date(0).toISOString() }), vectorKey)
  const ended = await vectors('POST', '/v1/embeddings', ids)
  assert.equal(ended.status, 401)
  assert.match(ended.text, /no longer available/)
  assert.equal(upstream.length, count)
})
