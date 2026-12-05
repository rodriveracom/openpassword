import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'

// A mock provider, synthetic keys and synthetic text only. Requests are given as bytes, since the bytes are the point.
const model = 'example-model'
// Judged against a schema, with no length limit: odd spacing, an order of members the broker would not choose, an
// escape and a character outside ASCII, none of which may change on the way.
const unbounded = `{
  "response_format": {"type":"json_schema","json_schema":{"name":"verdict","strict":true,"schema":{"type":"object","additionalProperties":false,"required":["pass"],"properties":{"pass":{"type":"boolean"},"notes":{"type":"object","additionalProperties":false,"properties":{"text":{"type":"string"}}}}}}},
  "reasoning_effort": "none",
  "messages": [
    {"role":"system","content":"Judge the example answer."},
    {"role":"user","content":"Answer: caf\\u00e9 or café?  "}
  ],
  "model": "example-model"
}
`
const bounded = `{"model":"example-model", "messages":[{"role":"user","content":"List two example colors as JSON."}], "max_completion_tokens":4000, "response_format":{"type":"json_object"}, "reasoning_effort":"none"}`

async function broker(t: TestContext, setting?: boolean, provider = 'openai') {
  const dir = mkdtempSync(join(tmpdir(), 'op-bytes-'))
  const sent: string[] = []
  const api = service(dir, undefined, async (_url, init) => {
    sent.push(String(init?.body))
    if (JSON.parse(String(init?.body)).stream)
      return new Response(frames, { headers: { 'content-type': 'text/event-stream' } })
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
        ...(setting === undefined ? {} : { add_missing_limit: setting }),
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
  const chat = (payload: string | Buffer) =>
    api.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload,
      headers: { authorization, 'content-type': 'application/json', 'idempotency-key': 'call-' + calls++ },
    })
  const reserved = () =>
    Number(db.prepare('SELECT reserved FROM model_charges ORDER BY rowid DESC LIMIT 1').get()!.reserved)
  const claimed = () => Number(db.prepare('SELECT COUNT(*) AS n FROM runs').get()!.n)
  const charge = () =>
    db.prepare('SELECT state,charged FROM model_charges ORDER BY rowid DESC LIMIT 1').get()!
  return { chat, sent, reserved, claimed, charge }
}

test('a bounded request with a response format reaches the provider byte for byte', async (t) => {
  for (const setting of [undefined, true]) {
    const b = await broker(t, setting)
    const res = await b.chat(bounded)
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(b.sent[0], bounded)
  }
})

test('an added limit is the only difference, and every byte sent is reserved', async (t) => {
  const b = await broker(t, true)
  const res = await b.chat(unbounded)
  assert.equal(res.statusCode, 200, res.body)
  const end = unbounded.lastIndexOf('}')
  assert.equal(
    b.sent[0],
    unbounded.slice(0, end) + ',"max_completion_tokens":4000' + unbounded.slice(end),
  )
  assert.equal(JSON.parse(b.sent[0]).max_completion_tokens, 4000)
  // A micro-dollar for each byte of input, so spaces that are sent are paid for.
  const compact = b.reserved()
  assert.equal((await b.chat(unbounded + ' '.repeat(5000))).statusCode, 200)
  assert.ok(b.reserved() - compact >= 4900, String(b.reserved() - compact))
  assert.ok(b.reserved() >= Buffer.byteLength(b.sent[1]) + 8000, String(b.reserved()))
})

test('bytes that could be read two ways are refused before anything is claimed or sent', async (t) => {
  const b = await broker(t, true)
  const ask = '"model":"example-model","messages":[{"role":"user","content":"Hi"}]'
  const refused: [string, string | Buffer][] = [
    ['a bound twice', `{${ask},"max_completion_tokens":5,"max_completion_tokens":4000}`],
    ['a name twice, once escaped', `{${ask},"max_completion_tokens":5,"\\u006dodel":"example-model"}`],
    ['twice in a message', '{"model":"example-model","messages":[{"role":"user","content":"a","content":"b"}]}'],
    [
      'twice deep in a schema',
      `{${ask},"response_format":{"type":"json_schema","json_schema":{"name":"v","schema":{"properties":{"a":{"type":"string","type":"number"}}}}}}`,
    ],
    ['a byte order mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(bounded)])],
    [
      'invalid UTF-8',
      Buffer.concat([
        Buffer.from('{"model":"example-model","messages":[{"role":"user","content":"'),
        Buffer.from([0xff]),
        Buffer.from('"}]}'),
      ]),
    ],
    ['a bound with a fraction', `{${ask},"max_completion_tokens":5.0}`],
  ]
  for (const [what, payload] of refused) {
    const res = await b.chat(payload)
    assert.equal(res.statusCode, 422, what + ' ' + res.body)
  }
  // Refused by the JSON parser, as on every request.
  const proto = await b.chat(
    `{${ask},"response_format":{"type":"json_schema","json_schema":{"name":"v","schema":{"__proto__":{}}}}}`,
  )
  assert.equal(proto.statusCode, 400, proto.body)
  assert.deepEqual(b.sent, [])
  assert.equal(b.claimed(), 0)
})

const frames =
  'data: {"choices":[{"delta":{"content":"Hi"}}],"usage":null}\n\n' +
  'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\n' +
  'data: [DONE]\n\n'

test('a streamed request that asks for usage goes on as written, and its last chunk is passed on and settled', async (t) => {
  const asked = `{ "stream":true, "stream_options":{ "include_usage": true }, "model":"example-model", "messages":[{"role":"assistant","name":"writer","tool_calls":[{"id":"call_1","type":"function","function":{"name":"read","arguments":"{}"}}]},{"role":"tool","tool_call_id":"call_1","content":"ok"}], "max_completion_tokens":5 }`
  for (const setting of [undefined, true]) {
    const b = await broker(t, setting)
    const res = await b.chat(asked)
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(b.sent[0], asked)
    assert.equal(res.body, frames)
    // Seven tokens at one micro-dollar and two at two.
    assert.deepEqual({ ...b.charge() }, { state: 'settled', charged: 11 })
  }
  // Without a limit of its own, the limit is the only difference.
  const set = await broker(t, true)
  const open = asked.replace(', "max_completion_tokens":5', '')
  assert.equal((await set.chat(open)).statusCode, 200)
  const end = open.lastIndexOf('}')
  assert.equal(set.sent[0], open.slice(0, end) + ',"max_completion_tokens":4000' + open.slice(end))
})

test('usage cannot be turned off on a budget, and stream_options goes only with a stream', async (t) => {
  const b = await broker(t, true)
  const ask = '"model":"example-model","messages":[{"role":"user","content":"Hi"}]'
  const off = await b.chat(`{${ask},"stream":true,"stream_options":{"include_usage":false}}`)
  assert.equal(off.statusCode, 422, off.body)
  assert.match(off.json().detail, /spending limit/)
  for (const body of [
    `{${ask},"stream_options":{"include_usage":true}}`,
    `{${ask},"stream":false,"stream_options":{"include_usage":true}}`,
    `{${ask},"stream":true,"stream_options":{}}`,
    `{${ask},"stream":true,"stream_options":{"include_usage":"yes"}}`,
    `{${ask},"stream":true,"stream_options":{"include_usage":true,"include_obfuscation":false}}`,
    `{${ask},"stream":true,"stream_options":null}`,
  ])
    assert.equal((await b.chat(body)).statusCode, 422, body)
  assert.deepEqual(b.sent, [])
})

test('streams lacking the request for usage, and grants without the setting or a format', async (t) => {
  const written = `{ "max_tokens":5, "model":"example-model", "messages":[{"role":"user","content":"Hi"}] }`
  const rewritten =
    '{"model":"example-model","messages":[{"role":"user","content":"Hi"}],"stream":false,"max_tokens":5}'
  const plain = await broker(t)
  assert.equal((await plain.chat(written)).statusCode, 200)
  assert.equal(plain.sent[0], rewritten)
  // A repeated name is taken there as it always was, since the provider receives only what the broker read.
  assert.equal((await plain.chat(written.replace('{ ', '{ "max_tokens":4, '))).statusCode, 200)
  assert.equal(plain.sent[1], rewritten)
  const set = await broker(t, true)
  const written2 = `{"stream":true, "model":"example-model","messages":[{"role":"user","content":"Hi"}]}`
  const streamed = await set.chat(written2)
  assert.equal(streamed.statusCode, 200, streamed.body)
  // Both missing members are put in, and nothing else is touched.
  assert.equal(
    set.sent[0],
    written2.slice(0, -1) + ',"max_completion_tokens":4000,"stream_options":{"include_usage":true}}',
  )
  // Without the setting, a stream that does not ask is written again with the request for usage, as before.
  const unset = await broker(t)
  assert.equal((await unset.chat(written2.replace('{', '{"max_tokens":5,'))).statusCode, 200)
  assert.equal(
    unset.sent[0],
    '{"model":"example-model","messages":[{"role":"user","content":"Hi"}],"stream":true,"max_tokens":5,"stream_options":{"include_usage":true}}',
  )
})
