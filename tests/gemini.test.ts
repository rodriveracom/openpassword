import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRequest, geminiAspectRatios, geminiModels, providers } from '../packages/connectors/index.ts'
import { service, type Limits } from '../server/service.ts'
import { store } from '../server/store.ts'

// Synthetic key and image only.
const key = 'example-gemini-key-0000000000000000'
const model = 'gemini-3.1-flash-image'
const op = 'gemini.image.generate'
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)
const build = (args: Record<string, unknown>, secret = key) => buildRequest('google_gemini', op, args, secret)

test('the request is fixed: one model, the key in a header only, a body built from the prompt and ratio', () => {
  assert.deepEqual(geminiModels, [model])
  assert.equal(providers.google_gemini.origin, 'https://generativelanguage.googleapis.com')
  const r = build({ model, prompt: 'A lighthouse at dusk', aspect_ratio: '16:9' })
  assert.equal(
    r.url.href,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent',
  )
  assert.equal(r.init.method, 'POST')
  const headers = r.init.headers as Record<string, string>
  assert.equal(headers['x-goog-api-key'], key)
  assert.equal(headers.Authorization, undefined)
  assert.equal(r.url.search, '')
  assert.equal(r.url.href.includes(key), false)
  assert.deepEqual(JSON.parse(String(r.init.body)), {
    contents: [{ role: 'user', parts: [{ text: 'A lighthouse at dusk' }] }],
    generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '16:9' } },
  })
  assert.equal(r.init.redirect, 'error')
  // Without a ratio there is no image configuration, and one image is the same as no count.
  const plain = build({ model, prompt: 'x', count: 1 })
  assert.deepEqual(JSON.parse(String(plain.init.body)).generationConfig, { responseModalities: ['IMAGE'] })
})

test('the model, the prompt, the ratio and the count are checked, and nothing else is accepted', () => {
  for (const bad of [
    { model: 'gemini-3.1-pro', prompt: 'x' },
    { model: 'models/gemini-3.1-flash-image', prompt: 'x' },
    { model: model + ':streamGenerateContent', prompt: 'x' },
    { model, prompt: '' },
    { model, prompt: '   ' },
    { model, prompt: 'x'.repeat(4001) },
    { model, prompt: 7 },
    { model, prompt: 'x', aspect_ratio: '7:5' },
    { model, prompt: 'x', aspect_ratio: 16 },
    { model, prompt: 'x', count: 2 },
    { model, prompt: 'x', count: 4 },
    { model, prompt: 'x', count: '1' },
    { model, prompt: 'x', safetySettings: [] },
    { model, prompt: 'x', generationConfig: { candidateCount: 4 } },
    { model, prompt: 'x', key: 'other' },
    { model, prompt: 'x', url: 'https://example.com' },
    { prompt: 'x' },
    { model },
  ])
    assert.throws(() => build(bad), JSON.stringify(bad))
  assert.equal(build({ model, prompt: 'x'.repeat(4000) }).init.method, 'POST')
  for (const ratio of geminiAspectRatios) assert.ok(build({ model, prompt: 'x', aspect_ratio: ratio }))
  // A credential that could not travel in a header is refused, not sent.
  for (const secret of ['', 'two words', 'line\nbreak', 'k'.repeat(301)])
    assert.throws(() => build({ model, prompt: 'x' }, secret))
})

const jpeg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(40, 1)])
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(40, 2)])
const tokenFile = (dir: string) => join(dir, readdirSync(dir).find((f) => f.endsWith('.token'))!)

async function broker(
  t: { after: (fn: () => Promise<void>) => void },
  answer: () => Response | Promise<Response>,
  limits: Limits = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'op-gemini-'))
  const calls: { url: string; headers: Headers; body: string }[] = []
  const api = service(
    dir,
    undefined,
    async (u, init) => {
      calls.push({ url: String(u), headers: new Headers(init?.headers), body: String(init?.body ?? '') })
      return answer()
    },
    undefined,
    undefined,
    limits,
  )
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const login = await post('/admin/login', { token: readFileSync(tokenFile(dir), 'utf8') })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const c = (
    await post(
      '/admin/connections',
      { provider: 'google_gemini', label: 'Images', external_identity: 'example', secret: key },
      h,
    )
  ).json()
  const g = (
    await post('/admin/grants', { label: 'Artist', connection_id: c.connection_id, operations: [op], hours: 1 }, h)
  ).json()
  const headers = { 'openpassword-protocol-version': '1', authorization: 'Bearer ' + g.access_token }
  const call = (args: object, idempotency_key: string) =>
    post(
      '/v1/operations/' + op + ':invoke',
      { connection_id: c.connection_id, operation_id: op, arguments: args, idempotency_key },
      headers,
    )
  // Making an image costs money, so the owner approves each call, and the same call is then made again.
  async function invoke(args: object, idempotency_key: string) {
    const first = await call(args, idempotency_key)
    if (first.json().status !== 'approval_required') return first
    assert.equal(
      (await post('/admin/approvals/' + first.json().execution_id, { approve: true }, h)).statusCode,
      200,
    )
    return call(args, idempotency_key)
  }
  const artifact = (id: string) => api.inject({ method: 'GET', url: '/v1/artifacts/' + id, headers })
  const db = () => new DatabaseSync(join(dir, 'vault.sqlite'))
  return { calls, call, invoke, artifact, dir, db, connection: String(c.connection_id) }
}

const answerWith = (...parts: object[]) => () => Response.json({ candidates: [{ content: { parts } }] })
const inline = (mimeType: string, bytes: Buffer | string) => ({
  inlineData: { mimeType, data: typeof bytes === 'string' ? bytes : bytes.toString('base64') },
})
const image = answerWith({ text: 'Here it is' }, inline('image/png', png))

test('an image costs money, so each call waits for the owner; then it is made and handed back as an artifact', async (t) => {
  const b = await broker(t, image)
  const args = { model, prompt: 'A lighthouse at dusk', aspect_ratio: '1:1' }
  const asked = (await b.call(args, 'image-1')).json()
  assert.equal(asked.status, 'approval_required')
  assert.equal(b.calls.length, 0)
  const res = await b.invoke(args, 'image-1')
  const done = res.json()
  assert.equal(done.status, 'confirmed', res.body)
  assert.equal(done.result, null)
  assert.equal(done.artifact.media_type, 'image/png')
  assert.equal(done.artifact.filename, 'image.png')
  assert.equal(done.artifact.size_bytes, png.length)
  assert.match(done.artifact.content_sha256, /^sha256:[0-9a-f]{64}$/)
  // One call went out, with the key in its header and nowhere else.
  assert.equal(b.calls.length, 1)
  assert.equal(b.calls[0].headers.get('x-goog-api-key'), key)
  assert.equal(b.calls[0].headers.get('authorization'), null)
  assert.equal(b.calls[0].url.includes(key), false)
  assert.equal(b.calls[0].body.includes(key), false)
  assert.equal(JSON.parse(b.calls[0].body).generationConfig.imageConfig.aspectRatio, '1:1')
  assert.equal(res.body.includes(key), false)
  const file = await b.artifact(done.artifact.artifact_id)
  assert.equal(file.statusCode, 200)
  assert.equal(file.headers['content-type'], 'image/png')
  assert.match(String(file.headers['content-disposition']), /filename="image\.png"/)
  assert.deepEqual(file.rawPayload, png)
  // The same call again is answered from the record, not made again.
  assert.equal((await b.invoke(args, 'image-1')).json().status, 'confirmed')
  assert.equal(b.calls.length, 1)
})

test('another model, extra fields and a bad count are refused before approval and before the provider is called', async (t) => {
  const b = await broker(t, image)
  for (const [args, status] of [
    [{ model: 'gemini-3.1-pro', prompt: 'x' }, 422],
    [{ model, prompt: 'x', count: 3 }, 422],
    [{ model, prompt: 'x', safetySettings: [] }, 422],
    [{ model, prompt: 'x', aspect_ratio: '7:5' }, 422],
  ] as const)
    assert.equal((await b.call(args, 'refused-' + JSON.stringify(args).length)).statusCode, status, JSON.stringify(args))
  assert.deepEqual(b.calls, [])
})

test('an answer without a usable image makes no artifact', async (t) => {
  const bad: [string, () => Response | Promise<Response>][] = [
    ['no image', answerWith({ text: 'no image' })],
    ['other type', answerWith(inline('text/html', 'PGI+'))],
    ['gif is not on the list', answerWith(inline('image/gif', png))],
    ['inherited name as a type', answerWith(inline('constructor', png))],
    ['inherited name toString', answerWith(inline('toString', png))],
    ['inherited name __proto__', answerWith(inline('__proto__', png))],
    ['jpeg declared, webp sent', answerWith(inline('image/jpeg', webp))],
    ['png declared, webp sent', answerWith(inline('image/png', webp))],
    ['webp declared, jpeg sent', answerWith(inline('image/webp', jpeg))],
    ['png declared, jpeg sent', answerWith(inline('image/png', jpeg))],
    ['jpeg declared, png sent', answerWith(inline('image/jpeg', png))],
    ['webp declared, png sent', answerWith(inline('image/webp', png))],
    ['not base64', answerWith(inline('image/png', 'not base64!!'))],
    ['wrong length', answerWith(inline('image/png', png.toString('base64').slice(1)))],
    ['empty', answerWith(inline('image/png', ''))],
    ['refused', () => new Response('refused', { status: 400 })],
  ]
  for (const [why, answer] of bad) {
    const b = await broker(t, answer)
    const res = await b.invoke({ model, prompt: 'x' }, 'none-1')
    assert.notEqual(res.json().status, 'confirmed', why)
    assert.equal(res.json().artifact, undefined, why)
    assert.equal(res.body.includes(key), false, why)
    const db = b.db()
    assert.equal(db.prepare('SELECT count(*) AS n FROM artifacts').get()!.n, 0, why)
    db.close()
  }
})

test('the final supported image is the one returned, whatever came before it', async (t) => {
  const b = await broker(t, answerWith(inline('image/png', png), { text: 'then' }, inline('image/webp', webp), inline('image/gif', png)))
  const done = (await b.invoke({ model, prompt: 'x' }, 'last-1')).json()
  assert.equal(done.status, 'confirmed')
  assert.equal(done.artifact.media_type, 'image/webp')
  assert.equal(done.artifact.filename, 'image.webp')
  assert.deepEqual((await b.artifact(done.artifact.artifact_id)).rawPayload, webp)
  const j = await broker(t, answerWith(inline('image/jpeg', jpeg)))
  const second = (await j.invoke({ model, prompt: 'x' }, 'last-2')).json()
  assert.equal(second.artifact.filename, 'image.jpg')
})

test('expired artifacts are removed from the store by any request, not only a mail one', async (t) => {
  const b = await broker(t, image)
  const db = b.db()
  t.after(() => db.close())
  const add = (id: string, expires: number) =>
    db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?)').run(id, b.connection, 'nobody', expires, 'x')
  add('art_old_1', 1)
  add('art_old_2', 1)
  add('art_live', Date.now() + 3600000)
  const count = () => Number(db.prepare('SELECT count(*) AS n FROM artifacts').get()!.n)
  assert.equal(count(), 3)
  // A download request of anything removes what has expired.
  assert.equal((await b.artifact('art_missing')).statusCode, 404)
  assert.deepEqual(db.prepare('SELECT id FROM artifacts').all().map((r) => r.id), ['art_live'])
  // So does the making of an image.
  add('art_old_3', 1)
  assert.equal((await b.invoke({ model, prompt: 'x' }, 'prune-1')).json().status, 'confirmed')
  assert.equal(db.prepare("SELECT count(*) AS n FROM artifacts WHERE id='art_old_3'").get()!.n, 0)
})

test('what a workspace keeps in artifacts is bounded, and a refusal is clear', async (t) => {
  const b = await broker(t, image, { artifactBytes: 2000 })
  const db = b.db()
  t.after(() => db.close())
  const size = () => Number(db.prepare('SELECT COALESCE(SUM(length(value)),0) AS n FROM artifacts').get()!.n)
  // Images are stored while they fit.
  const first = (await b.invoke({ model, prompt: 'one' }, 'cap-1')).json()
  assert.equal(first.status, 'confirmed')
  const one = size()
  assert.ok(one > 0 && one < 2000)
  // One that would not fit is not stored, and says why.
  db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?)').run('art_filler', b.connection, 'nobody', Date.now() + 3600000, 'x'.repeat(2000 - one - 10))
  const full = (await b.invoke({ model, prompt: 'two' }, 'cap-2')).json()
  assert.notEqual(full.status, 'confirmed')
  assert.equal(full.normalized_error.code, 'ARTIFACT_STORAGE_FULL')
  assert.equal(db.prepare('SELECT count(*) AS n FROM artifacts').get()!.n, 2)
  // With the limit reached, a new call is refused at once, before the provider is asked.
  db.prepare("UPDATE artifacts SET value=? WHERE id='art_filler'").run('x'.repeat(2000))
  const calls = b.calls.length
  assert.equal((await b.call({ model, prompt: 'three' }, 'cap-3')).statusCode, 409)
  assert.equal(b.calls.length, calls)
  // Expired artifacts do not count.
  db.prepare("UPDATE artifacts SET expires=1 WHERE id='art_filler'").run()
  assert.equal((await b.invoke({ model, prompt: 'four' }, 'cap-4')).json().status, 'confirmed')
})

test('the connection is checked again after the provider answers, and nothing is stored if it moved', async (t) => {
  let move = (): void => {}
  const b = await broker(t, () => {
    move()
    return image()
  })
  const db = b.db()
  t.after(() => db.close())
  const stored = () => Number(db.prepare('SELECT count(*) AS n FROM artifacts').get()!.n)
  // Its key is replaced while the provider works (a new revision).
  move = () => void db.prepare('UPDATE connections SET revision=revision+1 WHERE id=?').run(b.connection)
  const rotated = await b.invoke({ model, prompt: 'x' }, 'moved-1')
  assert.equal(rotated.statusCode, 409)
  assert.equal(stored(), 0)
  // The same call is refused the same way when it is repeated, and nothing is made of it.
  const repeated = await b.invoke({ model, prompt: 'x' }, 'moved-1')
  assert.equal(repeated.statusCode, 409)
  assert.equal(repeated.json().detail, 'Connection changed')
  assert.equal(stored(), 0)
  assert.equal(b.calls.length, 1)
  // The connection is retired while the provider works.
  move = () => void db.prepare('UPDATE connections SET active=0 WHERE id=?').run(b.connection)
  const retired = await b.invoke({ model, prompt: 'y' }, 'moved-2')
  assert.ok(retired.statusCode === 409 || retired.json().status !== 'confirmed', String(retired.statusCode))
  assert.equal(stored(), 0)
})

test('an artifact stored before types were kept still downloads, as before', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-gemini-legacy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let api = service(dir, undefined, async () => image())
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const login = await post('/admin/login', { token: readFileSync(tokenFile(dir), 'utf8') })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const c = (await post('/admin/connections', { provider: 'google_gemini', label: 'Images', external_identity: 'example', secret: key }, h)).json()
  const g = (await post('/admin/grants', { label: 'Artist', connection_id: c.connection_id, operations: [op], hours: 1 }, h)).json()
  await api.close()
  // A row of the earlier shape, sealed as the store seals: bytes only, no media type and no filename.
  const s = store(dir)
  s.db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?)').run(
    'art_legacy',
    c.connection_id,
    g.device_id,
    Date.now() + 3600000,
    s.seal({ binary: true, base64: Buffer.from('legacy bytes').toString('base64') }, 'art_legacy'),
  )
  s.db.close()
  api = service(dir, undefined, async () => image())
  t.after(() => api.close())
  const file = await api.inject({
    method: 'GET',
    url: '/v1/artifacts/art_legacy',
    headers: { 'openpassword-protocol-version': '1', authorization: 'Bearer ' + g.access_token },
  })
  assert.equal(file.statusCode, 200, file.body)
  assert.equal(file.headers['content-type'], 'application/octet-stream')
  assert.match(String(file.headers['content-disposition']), /filename="receipt"/)
  assert.equal(file.body, 'legacy bytes')
})

test('the artifact limit applies to a mail page as it does to an image', async (t) => {
  const ref = (file: string) => readFileSync(new URL('./fixtures/gmail/' + file, import.meta.url), 'utf8')
  const page = JSON.parse(ref('page-body.json')),
    m = page.messages[0]
  const dir = mkdtempSync(join(tmpdir(), 'op-gemini-mail-'))
  const api = service(
    dir,
    undefined,
    async (u) =>
      Response.json(
        new URL(String(u)).pathname.endsWith('/messages')
          ? { messages: [{ id: m.id }], nextPageToken: 'next-1' }
          : {
              id: m.id,
              threadId: m.thread_id,
              internalDate: String(m.internal_date_ms),
              labelIds: [page.label_id],
              raw: Buffer.from(m.raw_base64, 'base64').toString('base64url'),
            },
      ),
    undefined,
    undefined,
    { artifactBytes: 100 },
  )
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const login = await post('/admin/login', { token: readFileSync(tokenFile(dir), 'utf8') })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] },
    mail = 'google.gmail.messages.read_page'
  const c = (
    await post(
      '/admin/connections',
      { provider: 'google_workspace', label: 'Editorial', external_identity: 'example', secret: 'test-secret', resources: [page.label_id] },
      h,
    )
  ).json()
  const g = (await post('/admin/grants', { label: 'Reader', connection_id: c.connection_id, operations: [mail], hours: 1 }, h)).json()
  const res = await post(
    '/v1/operations/' + mail + ':invoke',
    {
      connection_id: c.connection_id,
      operation_id: mail,
      arguments: {
        label_id: page.label_id,
        starts_at: new Date(m.internal_date_ms - 1).toISOString(),
        ends_at: new Date(m.internal_date_ms + 1).toISOString(),
      },
      idempotency_key: 'mail-cap',
    },
    { 'openpassword-protocol-version': '1', authorization: 'Bearer ' + g.access_token },
  )
  const done = res.json()
  assert.notEqual(done.status, 'confirmed', res.body)
  assert.equal(done.normalized_error.code, 'ARTIFACT_STORAGE_FULL')
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(() => db.close())
  assert.equal(db.prepare('SELECT count(*) AS n FROM artifacts').get()!.n, 0)
})
