import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { digest } from '../server/store.ts'
import { completionLimitProviders } from '../server/models.ts'
import { loadRegistry } from '../server/model-registry.ts'

// A mock provider and synthetic keys only.
const model = 'example-model'
const messages = [{ role: 'user', content: 'Hi' }]
// An allowance for reasoning large enough to tell the two ways of reserving apart.
const tariff = (extra: object = {}) => ({
  source: 'https://example.com/pricing',
  as_of: '2026-12-04',
  budget_micro_usd: 1000000,
  input: 1000000,
  output: 2000000,
  reasoning_allowance_tokens: 1000,
  ...extra,
})

async function broker(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'op-limit-'))
  const sent: string[] = []
  const api = service(dir, undefined, async (_url, init) => {
    sent.push(String(init?.body))
    return Response.json({
      choices: [{ message: { role: 'assistant', content: 'Hello' } }],
      usage: { prompt_tokens: 3, completion_tokens: 4 },
    })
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
  let calls = 0
  async function grant(provider: string, setting?: boolean, prices: object = tariff()) {
    const connection = (
      await post(
        '/admin/connections',
        { provider, label: 'Models', external_identity: 'example', secret: 'test-token' },
        owner,
      )
    ).json().connection_id
    const made = await post(
      '/admin/grants',
      {
        label: 'App',
        connection_id: connection,
        operations: [provider + '.chat'],
        hours: 1,
        model_lease: {
          model,
          max_tokens: 100,
          calls: 100,
          tariff: prices,
          ...(setting === undefined ? {} : { add_missing_limit: setting }),
        },
      },
      owner,
    )
    assert.equal(made.statusCode, 200, made.body)
    const authorization = 'Bearer ' + made.json().access_token
    return (payload: object, key = 'call-' + calls++) =>
      post('/v1/chat/completions', payload, { authorization, 'idempotency-key': key })
  }
  const reserved = () =>
    Number(db.prepare('SELECT reserved FROM model_charges ORDER BY rowid DESC LIMIT 1').get()!.reserved)
  const actions = () =>
    db
      .prepare('SELECT action FROM events ORDER BY id')
      .all()
      .map((e) => String(e.action))
  return { api, db, owner, sent, grant, reserved, actions }
}

test('a request that states a bound is the same with the setting, and is sent as written', async (t) => {
  const b = await broker(t)
  const off = await b.grant('openai'),
    on = await b.grant('openai', true)
  const requests = [
    { model, messages, max_tokens: 10 },
    { max_completion_tokens: 20, messages, model, reasoning_effort: 'low', temperature: 0.5 },
  ]
  for (const request of requests) {
    assert.equal((await off(request)).statusCode, 200)
    const plain = b.reserved()
    assert.equal((await on(request)).statusCode, 200)
    // Without the setting the broker writes what it read, as before; with it the caller's bytes go on.
    assert.deepEqual(JSON.parse(b.sent.at(-2)!), { stream: false, ...request })
    assert.equal(b.sent.at(-1), JSON.stringify(request))
    assert.equal(b.reserved(), plain)
  }
  // The broker's own serialization of the validated request, as before the setting existed.
  assert.equal(
    b.sent[0],
    '{"model":"example-model","messages":[{"role":"user","content":"Hi"}],"stream":false,"max_tokens":10}',
  )
  // Both bounds, and a bound beyond the lease, are refused as before.
  assert.equal((await on({ model, messages, max_tokens: 5, max_completion_tokens: 5 })).statusCode, 422)
  assert.equal((await on({ model, messages, max_tokens: 101 })).statusCode, 403)
  assert.equal(b.actions().some((a) => a.includes('limit added')), false)
})

test('a missing bound is the lease’s, is reserved, and is recorded on the call', async (t) => {
  const b = await broker(t)
  const off = await b.grant('openai')
  const refused = await off({ model, messages })
  assert.equal(refused.statusCode, 422, refused.body)
  assert.match(refused.json().detail, /required/)
  assert.deepEqual(b.sent, [])

  const on = await b.grant('openai', true)
  assert.equal((await on({ model, messages }, 'once')).statusCode, 200)
  const added = b.reserved()
  assert.equal(
    b.sent[0],
    '{"model":"example-model","messages":[{"role":"user","content":"Hi"}],"max_completion_tokens":100}',
  )
  // The digest is of what was asked, and the key is spent whatever comes with it next.
  const run = b.db.prepare("SELECT hash FROM runs WHERE idem='once'").get()!
  assert.equal(
    run.hash,
    digest('{"messages":[{"content":"Hi","role":"user"}],"model":"example-model","stream":false}'),
  )
  assert.equal((await on({ model, messages }, 'once')).statusCode, 409)
  assert.equal((await on({ model, messages, max_completion_tokens: 100 }, 'once')).statusCode, 409)
  assert.ok(b.actions().includes('Model request claimed · limit added by OpenPassword: 100'))
  assert.ok(b.actions().includes('openai.chat · confirmed · limit added by OpenPassword: 100'))
  // Reserved exactly as the same bound sent by the caller.
  assert.equal((await on({ model, messages, max_completion_tokens: 100 })).statusCode, 200)
  assert.equal(b.reserved(), added)
  const report = (await b.api.inject({ url: '/admin/consumption', headers: b.owner })).json()
  assert.deepEqual(
    report.events.map((e: { limit_note: string | null }) => e.limit_note),
    [null, 'limit added by OpenPassword: 100'],
  )
  // The model must still be the lease's.
  assert.equal((await on({ model: 'another', messages })).statusCode, 403)
})

test('the added bound is held to the budget', async (t) => {
  const b = await broker(t)
  const on = await b.grant('openai', true, tariff({ budget_micro_usd: 150 }))
  assert.equal((await on({ model, messages })).statusCode, 402)
  assert.deepEqual(b.sent, [])
})

test('the field each provider takes', async (t) => {
  const b = await broker(t)
  const router = await b.grant('openrouter', true)
  assert.equal((await router({ model, messages })).statusCode, 200)
  assert.equal(JSON.parse(b.sent[0]).max_tokens, 100)
  assert.equal('max_completion_tokens' in JSON.parse(b.sent[0]), false)
  const moonshot = await b.grant('moonshot', true)
  assert.equal((await moonshot({ model, messages })).statusCode, 200)
  assert.equal(JSON.parse(b.sent[1]).max_completion_tokens, 100)
  assert.equal('max_tokens' in JSON.parse(b.sent[1]), false)
  const nebius = await b.grant('nebius', true)
  assert.equal((await nebius({ model, messages })).statusCode, 200)
  assert.equal(JSON.parse(b.sent[2]).max_tokens, 100)
  assert.equal('max_completion_tokens' in JSON.parse(b.sent[2]), false)
  // Nothing says reasoning is inside that bound there, so the allowance is reserved on top.
  assert.ok(b.reserved() >= 2200, String(b.reserved()))
  const catalogue = loadRegistry('registry/vendors')
  assert.deepEqual(
    ['openai', 'openrouter', 'moonshot', 'nebius'].filter(
      (id) => catalogue.vendors.get(id)!.endpoints.chat.max_tokens_param === 'max_completion_tokens',
    ),
    completionLimitProviders,
  )
})

test('an embeddings lease takes no length limit', async (t) => {
  const b = await broker(t)
  const connection = (
    await b.api.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: b.owner,
      payload: { provider: 'openai', label: 'Models', external_identity: 'example', secret: 'test-token' },
    })
  ).json().connection_id
  const made = await b.api.inject({
    method: 'POST',
    url: '/admin/grants',
    headers: b.owner,
    payload: {
      label: 'App',
      connection_id: connection,
      operations: ['openai.chat'],
      hours: 1,
      model_lease: {
        model: 'text-embedding-3-large',
        max_tokens: 1,
        calls: 1,
        add_missing_limit: true,
        tariff: {
          source: 'https://example.com/pricing',
          as_of: '2026-12-04',
          budget_micro_usd: 1000,
          input: 1000,
          kind: 'embedding',
        },
      },
    },
  })
  assert.equal(made.statusCode, 422, made.body)
})
