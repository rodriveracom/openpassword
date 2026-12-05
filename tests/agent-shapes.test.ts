// The shapes stock agent frameworks send, with synthetic text and numbers.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'

const chatModel = 'example-model'
const vectorModel = 'text-embedding-3-large'
const floats = () => Array.from({ length: 3072 }, (_, i) => i / 3072)
const encoded = (bytes = 12288) => Buffer.alloc(bytes, 7).toString('base64')

async function broker(t: TestContext, lease: object, answer: (body: any) => object) {
  const dir = mkdtempSync(join(tmpdir(), 'op-shapes-'))
  const sent: string[] = []
  const api = service(dir, undefined, async (_url, init) => {
    sent.push(String(init?.body))
    return Response.json(answer(JSON.parse(String(init?.body))))
  })
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const login = await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') })
  const owner = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const connection = (
    await post(
      '/admin/connections',
      { provider: 'openai', label: 'Models', external_identity: 'example', secret: 'test-token' },
      owner,
    )
  ).json().connection_id
  const made = await post(
    '/admin/grants',
    { label: 'App', connection_id: connection, operations: ['openai.chat'], hours: 1, model_lease: lease },
    owner,
  )
  assert.equal(made.statusCode, 200, made.body)
  const authorization = 'Bearer ' + made.json().access_token
  let calls = 0
  const send = (url: string, payload: string) =>
    api.inject({
      method: 'POST',
      url,
      payload,
      headers: { authorization, 'content-type': 'application/json', 'idempotency-key': 'call-' + calls++ },
    })
  const charge = () =>
    db.prepare('SELECT state,reserved,charged FROM model_charges ORDER BY rowid DESC LIMIT 1').get()!
  return { sent, send, charge }
}

const prices = { source: 'https://example.com/pricing', as_of: '2026-12-04', budget_micro_usd: 100000000 }
const chatBroker = (t: TestContext) =>
  broker(
    t,
    {
      model: chatModel,
      max_tokens: 1000,
      calls: 20,
      add_missing_limit: true,
      tariff: { ...prices, input: 1000000, output: 2000000 },
    },
    () => ({
      choices: [{ message: { role: 'assistant', content: 'Done' } }],
      usage: { prompt_tokens: 3, completion_tokens: 4 },
    }),
  )
const tools = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    type: 'function',
    function: {
      name: 'example_tool_' + i,
      description: 'Does the example thing number ' + i + '. '.repeat(40),
      parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
    },
  }))
const turn = (i: number, calls = 1) => [
  {
    role: 'assistant',
    name: 'example-agent',
    content: null,
    tool_calls: Array.from({ length: calls }, (_, n) => ({
      id: 'call_' + i + '_' + n,
      type: 'function',
      function: { name: 'example_tool_0', arguments: '{"value":"x"}' },
    })),
  },
  ...Array.from({ length: calls }, (_, n) => ({
    role: 'tool',
    tool_call_id: 'call_' + i + '_' + n,
    content: n ? 'ok' : [{ type: 'text', text: 'ok' }],
  })),
]

test('many tools and a long history without a length limit go on as written, with the limit added', async (t) => {
  const b = await chatBroker(t)
  const body = JSON.stringify({
    messages: [
      { role: 'system', content: 'Use the example tools.' },
      ...Array.from({ length: 100 }, (_, i) => turn(i)).flat(),
      ...turn(100, 128),
    ],
    model: chatModel,
    tools: tools(128),
    parallel_tool_calls: false,
    reasoning_effort: 'none',
    stream: false,
  })
  assert.ok(Buffer.byteLength(body) > 65536)
  const res = await b.send('/v1/chat/completions', body)
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(b.sent[0], body.slice(0, -1) + ',"max_completion_tokens":1000}')
  assert.ok(Number(b.charge().reserved) >= Buffer.byteLength(b.sent[0]))
})

test('more than the limits is refused', async (t) => {
  const b = await chatBroker(t)
  const ask = { model: chatModel, messages: [{ role: 'user', content: 'Hi' }] }
  for (const body of [
    { ...ask, tools: tools(129) },
    { ...ask, messages: turn(0, 129) },
    { ...ask, messages: Array.from({ length: 513 }, () => ask.messages[0]) },
  ])
    assert.equal((await b.send('/v1/chat/completions', JSON.stringify(body))).statusCode, 422)
  const huge = { ...ask, messages: Array.from({ length: 20 }, () => ({ role: 'user', content: 'x'.repeat(60000) })) }
  assert.equal((await b.send('/v1/chat/completions', JSON.stringify(huge))).statusCode, 413)
  assert.deepEqual(b.sent, [])
})

const vectorBroker = (t: TestContext, answer: (body: any) => object[], used = 11) =>
  broker(
    t,
    { model: vectorModel, max_tokens: 1, calls: 20, tariff: { ...prices, input: 1000000, kind: 'embedding' } },
    (body) => ({ data: answer(body), usage: { prompt_tokens: used, total_tokens: used } }),
  )
const one = (embedding: unknown) => [{ object: 'embedding', index: 0, embedding }]

test('token ids with base64 vectors: sent as written, counted exactly and settled on the usage', async (t) => {
  const b = await vectorBroker(t, () => one(encoded()), 9)
  const body = `{"input": [[15339, 1917, 6505, 11, 12, 13, 14, 15, 16, 17, 18]], "model": "${vectorModel}", "encoding_format": "base64"}`
  const res = await b.send('/v1/embeddings', body)
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(b.sent[0], body)
  assert.equal(res.json().data[0].embedding, encoded())
  // Eleven tokens at a micro-dollar each and the margin of five; then the nine the provider reports.
  assert.deepEqual({ ...b.charge() }, { state: 'settled', reserved: 16, charged: 9 })
})

test('a single token array and floats, and lists of arrays at the limits', async (t) => {
  const b = await vectorBroker(t, (body) => {
    const n = typeof body.input[0] === 'number' ? 1 : body.input.length
    return Array.from({ length: n }, (_, index) => ({ object: 'embedding', index, embedding: floats() }))
  })
  const single = await b.send('/v1/embeddings', JSON.stringify({ model: vectorModel, input: [1, 2, 3] }))
  assert.equal(single.statusCode, 200, single.body)
  assert.equal(single.json().data.length, 1)
  assert.equal(Number(b.charge().reserved), 8)
  const full = Array.from({ length: 12 }, () => Array.from({ length: 8192 }, () => 100257))
  const many = await b.send(
    '/v1/embeddings',
    JSON.stringify({ model: vectorModel, input: full, encoding_format: 'float' }),
  )
  assert.equal(many.statusCode, 200, many.body)
  assert.equal(many.json().data.length, 12)
  for (const input of [
    Array.from({ length: 8193 }, () => 1),
    Array.from({ length: 65 }, () => [1]),
    Array.from({ length: 13 }, () => Array.from({ length: 8000 }, () => 1)),
  ])
    assert.equal(
      (await b.send('/v1/embeddings', JSON.stringify({ model: vectorModel, input }))).statusCode,
      413,
    )
  assert.equal(b.sent.length, 2)
})

test('a vector of another width or format is not returned', async (t) => {
  for (const [format, embedding] of [
    ['base64', encoded(12284)],
    ['base64', encoded(12292)],
    ['base64', '!'.repeat(16384)],
    ['base64', floats()],
    ['float', encoded()],
    ['float', floats().slice(1)],
  ] as const) {
    const b = await vectorBroker(t, () => one(embedding))
    const res = await b.send(
      '/v1/embeddings',
      JSON.stringify({ model: vectorModel, input: [[1, 2]], encoding_format: format }),
    )
    assert.equal(res.statusCode, 502, format)
    assert.equal(res.json().data, undefined)
  }
})
