import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { embeddingModels } from '../server/models.ts'
import { tariff } from '../server/billing.ts'

// A mock provider and synthetic keys only.
const key = 'test-token-embeddings-0000'
const model = 'text-embedding-3-large'
const vector = () => Array.from({ length: 3072 }, (_, i) => i / 3072)
const good = (n: number, tokens = 10) => () =>
  Response.json({
    object: 'list',
    model,
    data: Array.from({ length: n }, (_, index) => ({ object: 'embedding', index, embedding: vector() })),
    usage: { prompt_tokens: tokens, total_tokens: tokens },
  })

async function broker(
  t: { after: (fn: () => Promise<void>) => void },
  answer: (call: number) => Response | Promise<Response>,
  options: { budget?: number; calls?: number } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'op-embed-'))
  const sent: { url: string; init: RequestInit; during: number }[] = []
  let db: DatabaseSync
  const api = service(dir, undefined, async (u, init) => {
    // What the budget holds while the provider is working: the reservation is already taken.
    const during = Number(db.prepare('SELECT available FROM model_budgets').get()?.available)
    sent.push({ url: String(u), init: init ?? {}, during })
    return answer(sent.length)
  })
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const token = join(dir, readdirSync(dir).find((f) => f.endsWith('.token'))!)
  const login = await post('/admin/login', { token: readFileSync(token, 'utf8') })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const c = (
    await post('/admin/connections', { provider: 'openai', label: 'Models', external_identity: 'example', secret: key }, h)
  ).json()
  const budget = options.budget ?? 1000
  const g = (
    await post(
      '/admin/grants',
      {
        label: 'Indexer',
        connection_id: c.connection_id,
        operations: ['openai.chat'],
        hours: 1,
        model_lease: {
          model,
          max_tokens: 1,
          calls: options.calls ?? 5,
          tariff: {
            kind: 'embedding',
            source: 'https://example.com/pricing',
            as_of: '2026-12-01',
            budget_micro_usd: budget,
            input: 130000,
          },
        },
      },
      h,
    )
  ).json()
  assert.ok(g.access_token, JSON.stringify(g))
  db = new DatabaseSync(join(dir, 'vault.sqlite'))
  const auth = { authorization: 'Bearer ' + g.access_token }
  const embed = (payload: object, headers: Record<string, string> = auth) => post('/v1/embeddings', payload, headers)
  const available = () => Number(db.prepare('SELECT available FROM model_budgets').get()!.available)
  const charge = () => db.prepare('SELECT state,reserved,charged FROM model_charges').get() as any
  return { api, dir, sent, embed, post, auth, db, available, charge, budget, grant: g.device_id as string, h }
}

test('texts are embedded in the OpenAI shape, the budget is reserved first and settled on the reported tokens', async (t) => {
  const b = await broker(t, good(2))
  const res = await b.embed({ model, input: ['hello', 'world'] })
  assert.equal(res.statusCode, 200, res.body)
  const out = res.json()
  assert.equal(out.object, 'list')
  assert.equal(out.model, model)
  assert.deepEqual(out.usage, { prompt_tokens: 10, total_tokens: 10 })
  assert.equal(out.data.length, 2)
  assert.deepEqual(out.data.map((d: any) => [d.object, d.index, d.embedding.length]), [['embedding', 0, 3072], ['embedding', 1, 3072]])
  // One call went to the provider's embeddings route, with the key in its header and the body as it was sent.
  assert.equal(b.sent.length, 1)
  assert.equal(b.sent[0].url, 'https://api.openai.com/v1/embeddings')
  assert.equal(b.sent[0].init.redirect, 'error')
  assert.equal(new Headers(b.sent[0].init.headers).get('authorization'), 'Bearer ' + key)
  assert.equal(String(b.sent[0].init.body), JSON.stringify({ model, input: ['hello', 'world'] }))
  assert.equal(res.body.includes(key), false)
  // Reserved while the provider worked (10 bytes + 16 each, priced, and the allowance), then settled on 10 tokens.
  assert.equal(b.sent[0].during, b.budget - 11)
  assert.deepEqual([b.charge().state, b.charge().charged], ['settled', 2])
  assert.equal(b.available(), b.budget - 2)
  // The consumption view has the call with its input tokens, as a chat call would.
  const used = b.db.prepare('SELECT operation,model,input_tokens,output_tokens,outcome FROM consumption_events').get()
  assert.deepEqual({ ...used }, { operation: 'openai.embeddings', model, input_tokens: 10, output_tokens: 0, outcome: 'confirmed' })
})

test('a text alone is accepted, and a call uses one of the lease', async (t) => {
  const b = await broker(t, good(1), { calls: 1 })
  assert.equal((await b.embed({ model, input: 'one text' })).statusCode, 200)
  assert.equal(JSON.parse(String(b.sent[0].init.body)).input, 'one text')
  const second = await b.embed({ model, input: 'again' })
  assert.equal(second.statusCode, 403)
  assert.equal(b.sent.length, 1)
})

test('another model, other fields and a wrong tariff are refused before the provider is asked', async (t) => {
  const b = await broker(t, good(1))
  assert.equal((await b.embed({ model: 'text-embedding-3-small', input: 'x' })).statusCode, 403)
  assert.equal((await b.embed({ model: 'gpt-4o', input: 'x' })).statusCode, 403)
  for (const extra of [{ dimensions: 256 }, { dimensions: 3072 }, { encoding_format: 'hex' }, { user: 'someone' }, { stream: true }])
    assert.equal((await b.embed({ model, input: 'x', ...extra })).statusCode, 422, JSON.stringify(extra))
  for (const input of ['', [], [''], [[]], [1.5], [-1], ['a', 1], [[1], 'a'], [['a']], { a: 1 }, null])
    assert.equal((await b.embed({ model, input })).statusCode, 422, JSON.stringify(input))
  // The model offered for embeddings is not available for chat, and an embeddings budget does not pay for a chat.
  const chat = await b.post('/v1/chat/completions', { model, max_tokens: 1, messages: [{ role: 'user', content: 'x' }] }, b.auth)
  assert.equal(chat.statusCode, 403)
  assert.deepEqual(b.sent, [])
  assert.equal(b.available(), b.budget)
})

test('no grant, a bad one and an expired one are refused', async (t) => {
  const b = await broker(t, good(1))
  assert.equal((await b.embed({ model, input: 'x' }, {})).statusCode, 401)
  assert.equal((await b.embed({ model, input: 'x' }, { authorization: 'Bearer ' + 'a'.repeat(43) })).statusCode, 401)
  b.db.prepare('UPDATE grants SET expires=1').run()
  assert.equal((await b.embed({ model, input: 'x' })).statusCode, 401)
  b.db.prepare('UPDATE grants SET expires=?,access_until=1').run(Date.now() + 3600000)
  assert.equal((await b.embed({ model, input: 'x' })).statusCode, 401)
  assert.deepEqual(b.sent, [])
})

test('an input above the limits is refused clearly, and nothing is reserved', async (t) => {
  const b = await broker(t, good(1))
  const many = Array.from({ length: 65 }, () => 'x')
  const long = ['x'.repeat(32001)]
  const together = Array.from({ length: 7 }, () => 'x'.repeat(30000))
  for (const input of [many, long, together]) {
    const res = await b.embed({ model, input })
    assert.equal(res.statusCode, 413)
    assert.match(res.json().detail, /too large/)
  }
  assert.deepEqual(b.sent, [])
  assert.equal(b.available(), b.budget)
  // At the limits themselves it goes through.
  const edge = await b.embed({ model, input: Array.from({ length: 64 }, () => 'x') })
  assert.equal(edge.statusCode, 502)
  assert.equal(b.sent.length, 1)
})

test('a provider that refuses gives the reservation back', async (t) => {
  const b = await broker(t, () => new Response(JSON.stringify({ error: { message: 'bad key sk-secret' } }), { status: 429 }))
  const res = await b.embed({ model, input: ['hello', 'world'] })
  assert.equal(res.statusCode, 502)
  assert.equal(res.body.includes(key), false)
  assert.equal(res.body.includes('sk-secret'), false)
  // It was taken while the provider worked, and is all back.
  assert.equal(b.sent[0].during, b.budget - 11)
  assert.equal(b.charge().state, 'refunded')
  assert.equal(b.available(), b.budget)
})

test('only a refusal known to be unbilled gives the reservation back; any other failure, an unclassified 4xx too, holds it', async (t) => {
  for (const [status, state] of [
    [400, 'refunded'], [401, 'refunded'], [403, 'refunded'], [404, 'refunded'], [422, 'refunded'], [429, 'refunded'],
    // Other statuses are not known to be unbilled, a 4xx among them.
    [402, 'held'], [405, 'held'], [408, 'held'], [409, 'held'], [410, 'held'], [413, 'held'], [418, 'held'], [451, 'held'],
    [499, 'held'], [500, 'held'], [502, 'held'], [503, 'held'], [504, 'held'],
  ] as const) {
    const b = await broker(t, () => new Response('no', { status }))
    assert.equal((await b.embed({ model, input: ['hello', 'world'] })).statusCode, 502, String(status))
    assert.equal(b.charge().state, state, String(status))
    assert.equal(b.available(), state === 'refunded' ? b.budget : b.budget - 11, String(status))
  }
  // An answer that cannot be read after the request went out is held as well.
  const b = await broker(t, () => new Response('not json', { status: 200 }))
  assert.equal((await b.embed({ model, input: ['hello', 'world'] })).statusCode, 502)
  assert.equal(b.charge().state, 'held')
  assert.equal(b.available(), b.budget - 11)
})

test('a spent budget is refused with 402 before the provider is asked', async (t) => {
  const b = await broker(t, good(1), { budget: 5 })
  const res = await b.embed({ model, input: 'hello' })
  assert.equal(res.statusCode, 402)
  assert.deepEqual(b.sent, [])
  assert.equal(b.available(), 5)
  // The call was not used up either: the lease still has all of its calls.
  assert.equal(Number(b.db.prepare('SELECT remaining FROM model_leases').get()!.remaining), 5)
  // One whose reservation fits is served. If the provider reports more than was reserved, the charge is held, not taken.
  const small = await broker(t, good(1, 100000), { budget: 20 })
  assert.equal((await small.embed({ model, input: 'hi' })).statusCode, 200)
  assert.equal(small.charge().state, 'held')
  assert.equal(small.available(), 20 - 8)
})

test('a result that is not what was asked for is not returned, and is charged only on the reported tokens', async (t) => {
  const short = vector().slice(1)
  const cases: [string, () => Response, string, number | null][] = [
    ['a vector of the wrong length, with usage', () => Response.json({ data: [{ index: 0, embedding: short }, { index: 1, embedding: vector() }], usage: { prompt_tokens: 7, total_tokens: 7 } }), 'settled', 1],
    ['too few vectors, with usage', () => Response.json({ data: [{ index: 0, embedding: vector() }], usage: { prompt_tokens: 7, total_tokens: 7 } }), 'settled', 1],
    ['too many vectors, with usage', () => Response.json({ data: Array.from({ length: 3 }, (_, index) => ({ index, embedding: vector() })), usage: { prompt_tokens: 7, total_tokens: 7 } }), 'settled', 1],
    ['indexes that repeat', () => Response.json({ data: [{ index: 0, embedding: vector() }, { index: 0, embedding: vector() }], usage: { prompt_tokens: 7, total_tokens: 7 } }), 'settled', 1],
    ['a vector of the wrong length, without usage', () => Response.json({ data: [{ index: 0, embedding: short }, { index: 1, embedding: vector() }] }), 'held', null],
    ['no vectors at all', () => Response.json({ usage: { prompt_tokens: 7, total_tokens: 7 } }), 'settled', 1],
    ['a usage count that is not a count', () => Response.json({ data: [{ index: 0, embedding: vector() }, { index: 1, embedding: vector() }], usage: { prompt_tokens: -3, total_tokens: 'many' } }), 'held', null],
    ['numbers that are not numbers', () => Response.json({ data: [{ index: 0, embedding: ['a', ...vector().slice(1)] }, { index: 1, embedding: vector() }], usage: { prompt_tokens: 7, total_tokens: 7 } }), 'settled', 1],
  ]
  for (const [why, answer, state, charged] of cases) {
    const b = await broker(t, answer)
    const res = await b.embed({ model, input: ['hello', 'world'] })
    assert.equal(res.statusCode, 502, why)
    assert.equal(res.json().data, undefined, why)
    assert.equal(res.body.includes(key), false, why)
    assert.equal(b.charge().state, state, why)
    if (charged !== null) assert.equal(b.charge().charged, charged, why)
    // Charged on what was reported; or, when nothing usable was, held at the whole reservation. Never returned.
    assert.equal(b.available(), state === 'settled' ? b.budget - Number(charged) : b.budget - 11, why)
  }
})

test('the vectors come back in order of their index', async (t) => {
  const first = vector().map((x) => x + 1)
  const b = await broker(t, () =>
    Response.json({
      data: [
        { index: 1, embedding: vector() },
        { index: 0, embedding: first },
      ],
      usage: { prompt_tokens: 3, total_tokens: 3 },
    }),
  )
  const out = (await b.embed({ model, input: ['a', 'b'] })).json()
  assert.deepEqual(out.data[0].embedding, first)
  assert.deepEqual(out.data.map((d: any) => d.index), [0, 1])
})

test('embedding tariffs are optional in kind and still read the old ones', () => {
  const base = { budget_micro_usd: 100, input: 1, source: 'https://example.com/pricing', as_of: '2026-12-01' }
  // As before: a chat tariff states an output rate, and has no kind.
  assert.equal(tariff.safeParse({ ...base, output: 2 }).success, true)
  assert.equal(tariff.safeParse(base).success, false)
  assert.equal(tariff.safeParse({ ...base, kind: 'embedding' }).success, true)
  assert.equal(tariff.safeParse({ ...base, kind: 'chat', output: 2 }).success, false)
  assert.equal(tariff.parse({ ...base, output: 2 }).kind, undefined)
  // An embeddings tariff states input only: no output, cache or reasoning rate, allowance or mapping.
  const embedding = { ...base, kind: 'embedding' }
  for (const extra of [
    { output: 0 },
    { output: 2 },
    { cache_read: 1 },
    { cache_write: 1 },
    { reasoning: 1 },
    { reasoning_allowance_tokens: 10 },
    { mapping: { prompt: 'prompt_tokens', completion: 'completion_tokens' } },
    { mapping: { prompt: 'usage.input_tokens', completion: 'usage.output_tokens' } },
  ])
    assert.equal(tariff.safeParse({ ...embedding, ...extra }).success, false, JSON.stringify(extra))
  assert.equal(tariff.safeParse({ ...embedding, reasoning_allowance_tokens: 0 }).success, true)
  // The models offered are configured, and each has its vector length.
  assert.deepEqual([...embeddingModels(undefined)], [[model, 3072]])
  assert.deepEqual([...embeddingModels('a-model:8,b-model:16')], [['a-model', 8], ['b-model', 16]])
  assert.throws(() => embeddingModels('bad model:8'))
  assert.throws(() => embeddingModels('a-model:0'))
})

test('a grant cannot carry an embeddings tariff with a chat usage mapping, and the charge is the input tokens at the input rate', async (t) => {
  const b = await broker(t, good(1, 30000), { budget: 300000 })
  // 30,000 input tokens at 130,000 a million is 3,900, whatever else the response says.
  const res = await b.embed({ model, input: 'x'.repeat(30000) })
  assert.equal(res.statusCode, 200)
  assert.deepEqual([b.charge().state, b.charge().charged], ['settled', 3900])
  assert.equal(b.available(), 300000 - 3900)
  const made = await b.post(
    '/admin/grants',
    {
      label: 'Mapped',
      connection_id: (b.db.prepare('SELECT connection_id FROM grants').get() as any).connection_id,
      operations: ['openai.chat'],
      hours: 1,
      model_lease: {
        model,
        max_tokens: 1,
        calls: 1,
        tariff: {
          kind: 'embedding',
          source: 'https://example.com/pricing',
          as_of: '2026-12-01',
          budget_micro_usd: 100,
          input: 1,
          mapping: { prompt: 'usage.input_tokens', completion: 'usage.output_tokens' },
        },
      },
    },
    b.h,
  )
  assert.equal(made.statusCode, 422)
})

test('a budget no route could spend is refused when the grant is made', async (t) => {
  const b = await broker(t, good(1))
  const price = { source: 'https://example.com/pricing', as_of: '2026-12-01', budget_micro_usd: 100, input: 1 }
  const connection = (b.db.prepare('SELECT connection_id FROM grants').get() as any).connection_id
  const make = (model_lease: object, connection_id = connection, operation = 'openai.chat') =>
    b.post(
      '/admin/grants',
      { label: 'Budget', connection_id, operations: [operation], hours: 1, model_lease },
      b.h,
    )
  const lease = (name: string, tariff: object) => ({ model: name, max_tokens: 1, calls: 1, tariff })
  const grants = () => Number(b.db.prepare('SELECT count(*) AS n FROM grants').get()!.n)
  const before = grants()
  assert.equal((await make(lease('gpt-4o', { ...price, kind: 'embedding' }))).statusCode, 422)
  assert.equal((await make(lease(model, { ...price, output: 1 }))).statusCode, 422)
  const other = (
    await b.post(
      '/admin/connections',
      { provider: 'openrouter', label: 'Other', external_identity: 'example', secret: key },
      b.h,
    )
  ).json()
  assert.equal((await make(lease(model, { ...price, kind: 'embedding' }), other.connection_id, 'openrouter.chat')).statusCode, 422)
  // Nothing of a refused grant is kept.
  assert.equal(grants(), before)
  assert.equal(Number(b.db.prepare('SELECT count(*) AS n FROM model_budgets').get()!.n), 1)
  assert.equal((await make(lease(model, { ...price, kind: 'embedding' }))).statusCode, 200)
  assert.equal((await make(lease('gpt-4o', { ...price, output: 1 }))).statusCode, 200)
})

test('a concurrent burst reserves before dispatch and records each accepted execution once', async t => {
  const b = await broker(t, good(1), {calls: 2})
  const {installEngineSchema}=await import('../server/engine-schema.ts')
  installEngineSchema(b.db)
  const send=(id:string)=>b.embed({model,input:'same'}, {...b.auth,'idempotency-key':id})
  const replies=await Promise.all(['first','first','second','overflow'].map(send))
  assert.deepEqual(replies.map(x=>x.statusCode).sort(),[200,200,403,409])
  assert.equal(b.sent.length,2)
  assert.equal(b.sent[0].during,b.sent[1].during)
  assert.equal(b.db.prepare("SELECT count(*) n FROM model_charges").get()!.n,2)
  assert.equal(b.db.prepare("SELECT count(*) n FROM engine_accounting WHERE kind='meter' AND state='reserved'").get()!.n,2)
  assert.equal(b.db.prepare("SELECT remaining FROM model_leases").get()!.remaining,0)
})

test('forty simultaneous small model requests fit admission',async t=>{
 const b=await broker(t,good(1),{calls:40,budget:100000})
 const results=await Promise.all(Array.from({length:40},()=>b.embed({model,input:'hello'})))
 assert.ok(results.every(x=>x.statusCode===200),JSON.stringify(results.map(x=>x.statusCode)))
 assert.equal(b.sent.length,40)
})
