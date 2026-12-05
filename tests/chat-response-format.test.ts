import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'

// A mock provider, synthetic keys and synthetic text only.
const model = 'example-model'
const verdict = {
  type: 'json_schema',
  json_schema: {
    name: 'verdict',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['pass', 'findings'],
      properties: {
        pass: { type: 'boolean' },
        findings: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['line', 'reason'],
            properties: { line: { type: 'integer' }, reason: { type: 'string' } },
          },
        },
      },
    },
  },
}
// Graded against a schema, with no length limit of its own.
const judged = {
  model,
  messages: [
    { role: 'system', content: 'Judge the example answer.' },
    { role: 'user', content: 'Answer: forty-two.' },
  ],
  response_format: verdict,
  reasoning_effort: 'none',
}
const listed = {
  model,
  messages: [{ role: 'user', content: 'List two example colors as JSON.' }],
  max_completion_tokens: 4000,
  response_format: { type: 'json_object' },
  reasoning_effort: 'none',
}

async function broker(t: TestContext, provider = 'openai', setting = true) {
  const dir = mkdtempSync(join(tmpdir(), 'op-format-'))
  const sent: Record<string, unknown>[] = []
  const api = service(dir, undefined, async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)))
    return Response.json({
      choices: [{ message: { role: 'assistant', content: '{}' } }],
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
        max_tokens: 4000,
        calls: 100,
        add_missing_limit: setting,
        tariff: {
          source: 'https://example.com/pricing',
          as_of: '2026-12-04',
          budget_micro_usd: 10000000,
          input: 1000000,
          output: 2000000,
        },
      },
    },
    owner,
  )
  assert.equal(made.statusCode, 200, made.body)
  const authorization = 'Bearer ' + made.json().access_token
  let calls = 0
  const chat = (payload: object) =>
    post('/v1/chat/completions', payload, { authorization, 'idempotency-key': 'call-' + calls++ })
  const reserved = () =>
    Number(db.prepare('SELECT reserved FROM model_charges ORDER BY rowid DESC LIMIT 1').get()!.reserved)
  return { chat, sent, reserved }
}

test('a schema-judged request without a length limit and a JSON request with one are admitted', async (t) => {
  const b = await broker(t)
  const first = await b.chat(judged)
  assert.equal(first.statusCode, 200, first.body)
  assert.deepEqual(b.sent[0].response_format, verdict)
  assert.equal(b.sent[0].max_completion_tokens, 4000)
  assert.equal(b.sent[0].reasoning_effort, 'none')
  const second = await b.chat(listed)
  assert.equal(second.statusCode, 200, second.body)
  assert.deepEqual(b.sent[1].response_format, { type: 'json_object' })
  assert.equal((await b.chat({ ...listed, response_format: { type: 'text' } })).statusCode, 200)
  const described = { ...verdict, json_schema: { ...verdict.json_schema, description: 'A verdict' } }
  assert.equal((await b.chat({ ...listed, response_format: described })).statusCode, 200)
  // Without the grant's setting the same unbounded request is refused, as any is.
  const strict = await broker(t, 'openai', false)
  assert.equal((await strict.chat(judged)).statusCode, 422)
})

// A turn of an agent at work: named participants, a tool call, and the tool's answer in text parts.
const conversation = [
  { role: 'system', name: 'rules', content: 'Answer about the example file.' },
  { role: 'developer', name: 'harness', content: 'Use the tool.' },
  { role: 'user', name: 'requester_1', content: 'What does it say?' },
  {
    role: 'assistant',
    name: 'writer-a',
    content: null,
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }],
  },
  {
    role: 'tool',
    tool_call_id: 'call_1',
    content: [
      { type: 'text', text: 'First example part.' },
      { type: 'text', text: 'Second example part.' },
    ],
  },
]

test('named messages and tool text parts are admitted, forwarded as given and reserved', async (t) => {
  const b = await broker(t)
  const body = {
    model,
    messages: conversation,
    max_completion_tokens: 100,
    parallel_tool_calls: false,
    reasoning_effort: 'none',
    response_format: verdict,
    stream: false,
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
  }
  const res = await b.chat(body)
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(b.sent[0], body)
  const first = b.reserved()
  const longer = conversation.map((m) =>
    m.role === 'tool' ? { ...m, content: [{ type: 'text', text: 'x'.repeat(5000) }] } : m,
  )
  assert.equal((await b.chat({ ...body, messages: longer })).statusCode, 200)
  assert.ok(b.reserved() - first >= 4900, String(b.reserved() - first))
})

test('other names and other content parts are refused', async (t) => {
  const b = await broker(t)
  const [system, , user, assistant, tool] = conversation
  const part = { type: 'text', text: 'example' }
  for (const message of [
    { ...user, name: 'two words' },
    { ...user, name: '' },
    { ...user, name: 'a'.repeat(65) },
    { ...system, name: 7 },
    { ...assistant, name: null },
    { role: 'assistant' },
    { role: 'assistant', content: null },
    { ...tool, name: 'read' },
    { ...tool, content: [] },
    { ...tool, content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] },
    { ...tool, content: [{ ...part, extra: 1 }] },
    { ...tool, content: [{ type: 'text' }] },
    { ...tool, content: ['example'] },
    { ...tool, content: Array.from({ length: 129 }, () => part) },
    { ...tool, content: [0, 1].map(() => ({ type: 'text', text: 'x'.repeat(32001) })) },
    { ...user, content: [part] },
  ]) {
    const res = await b.chat({ model, messages: [message], max_completion_tokens: 5 })
    assert.equal(res.statusCode, 422, JSON.stringify(message).slice(0, 80))
  }
  assert.deepEqual(b.sent, [])
})

test('the format counts toward what is reserved', async (t) => {
  const b = await broker(t)
  const { response_format, ...plain } = listed
  assert.equal((await b.chat(plain)).statusCode, 200)
  const without = b.reserved()
  assert.equal((await b.chat({ ...plain, response_format: verdict })).statusCode, 200)
  // A micro-dollar for each byte of input.
  assert.ok(b.reserved() - without >= Buffer.byteLength(JSON.stringify(verdict)), String(b.reserved() - without))
})

test('any other shape is refused, and so is the field on a provider that does not take it', async (t) => {
  const b = await broker(t)
  const inner = verdict.json_schema
  for (const response_format of [
    'json_object',
    {},
    { type: 'xml' },
    { type: 'json_object', extra: 1 },
    { type: 'text', json_schema: inner },
    { type: 'json_schema' },
    { ...verdict, extra: 1 },
    { type: 'json_schema', json_schema: { ...inner, extra: 1 } },
    { type: 'json_schema', json_schema: { schema: {} } },
    { type: 'json_schema', json_schema: { name: 'verdict' } },
    { type: 'json_schema', json_schema: { ...inner, name: 'two words' } },
    { type: 'json_schema', json_schema: { ...inner, name: 'a'.repeat(65) } },
    { type: 'json_schema', json_schema: { ...inner, description: 'a'.repeat(4001) } },
    { type: 'json_schema', json_schema: { ...inner, schema: [] } },
    { type: 'json_schema', json_schema: { ...inner, strict: 'yes' } },
  ])
    assert.equal(
      (await b.chat({ ...listed, response_format })).statusCode,
      422,
      JSON.stringify(response_format).slice(0, 80),
    )
  assert.deepEqual(b.sent, [])
  const router = await broker(t, 'openrouter')
  const refused = await router.chat({
    model,
    messages: listed.messages,
    max_tokens: 5,
    response_format: { type: 'json_object' },
  })
  assert.equal(refused.statusCode, 422, refused.body)
  assert.match(refused.json().detail, /response_format/)
  assert.deepEqual(router.sent, [])
})
