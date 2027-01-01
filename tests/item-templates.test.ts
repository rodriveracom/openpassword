import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { releaseSigningSchema } from '../server/release-signing.ts'

test('an item has a category, tags and further fields, versioned with it, secret ones sealed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-templates-')),
    api = service(dir)
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, cookie = '') => api.inject({ method: 'POST', url, payload, headers: { cookie } })
  const get = (url: string, cookie = '') => api.inject({ url, headers: { cookie } })
  const login = async (token: string) => String((await post('/admin/login', { token })).headers['set-cookie']).split(';')[0]
  const owner = await login(readFileSync(join(dir, 'operator.token'), 'utf8'))
  const viewer = await login((await post('/admin/members', { role: 'viewer', label: 'Reader' }, owner)).json().token)

  const legacy = (await post('/admin/items', { title: 'Old item', username: 'me', value: 'plain-secret' }, owner)).json().id
  const made = await post(
    '/admin/items',
    {
      title: 'deepgram',
      username: 'api.deepgram.com',
      value: 'sk-primary-0001',
      category: 'api_credentials',
      tags: ['voice', 'prod'],
      fields: [
        { label: 'hostname', value: 'api.deepgram.com', secret: false },
        { label: 'env var', value: 'DEEPGRAM_API_KEY', secret: false },
        { label: 'webhook secret', value: 'whsec-0002', secret: true },
      ],
    },
    owner,
  )
  assert.equal(made.statusCode, 200, made.body)
  const id = made.json().id

  // An item made before categories reads as a password, with nothing extra.
  const old = (await get('/admin/items/' + legacy, owner)).json()
  assert.deepEqual([old.category, old.tags, old.fields, old.secret_fields], ['password', [], [], []])
  // The list names the category and filters by it.
  const all = (await get('/admin/items', owner)).json().rows
  assert.deepEqual(all.map((r: { title: string; category: string }) => [r.title, r.category]).sort(), [['Old item', 'password'], ['deepgram', 'api_credentials']])
  const only = (await get('/admin/items?category=api_credentials', owner)).json()
  assert.deepEqual(only.rows.map((r: { id: string }) => r.id), [id])
  assert.equal((await get('/admin/items?category=nonsense', owner)).statusCode, 422)

  // The item page shows the clear fields and the labels of the secret ones, never their values, to anyone who can see it.
  for (const who of [owner, viewer]) {
    const shown = await get('/admin/items/' + id, who)
    const item = shown.json()
    assert.equal(item.category, 'api_credentials')
    assert.deepEqual(item.tags, ['voice', 'prod'])
    assert.deepEqual(item.fields, [{ label: 'hostname', value: 'api.deepgram.com' }, { label: 'env var', value: 'DEEPGRAM_API_KEY' }])
    assert.deepEqual(item.secret_fields, ['webhook secret'])
    assert.ok(!shown.body.includes('whsec-0002') && !shown.body.includes('sk-primary-0001'))
  }
  // The secret field is sealed at rest.
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM item_docs').all()).includes('whsec-0002'))
  // Opening it is a reveal, for those who may reveal.
  const revealed = (await post('/admin/items/' + id + '/reveal', {}, owner)).json()
  assert.equal(revealed.value, 'sk-primary-0001')
  assert.deepEqual(revealed.fields.map((f: { label: string; value: string }) => [f.label, f.value]), [
    ['hostname', 'api.deepgram.com'],
    ['env var', 'DEEPGRAM_API_KEY'],
    ['webhook secret', 'whsec-0002'],
  ])

  // An edit of tags or fields is a new version; a title-only edit keeps the fields in force.
  const edited = await post('/admin/items/' + id, { expected_version: 1, tags: ['voice'], fields: [{ label: 'hostname', value: 'eu.deepgram.com', secret: false }] }, owner)
  assert.equal(edited.json().version, 2, edited.body)
  assert.equal((await post('/admin/items/' + id, { expected_version: 2, title: 'deepgram eu' }, owner)).json().version, 3)
  const now = (await get('/admin/items/' + id, owner)).json()
  assert.deepEqual([now.tags, now.fields, now.secret_fields], [['voice'], [{ label: 'hostname', value: 'eu.deepgram.com' }], []])
  // Restoring version 1 brings its tags and fields back, secret one included, as version 4.
  assert.equal((await post('/admin/items/' + id + '/restore', { version: 1, expected_version: 3 }, owner)).json().version, 4)
  const back = (await post('/admin/items/' + id + '/reveal', {}, owner)).json()
  assert.deepEqual(back.fields.map((f: { label: string }) => f.label), ['hostname', 'env var', 'webhook secret'])
  assert.deepEqual((await get('/admin/items/' + id, owner)).json().tags, ['voice', 'prod'])
  // Restoring an item that never had fields clears them rather than keeping a later set.
  const plain = (await post('/admin/items', { title: 'Plain', username: '', value: 'p1' }, owner)).json().id
  assert.equal((await post('/admin/items/' + plain, { expected_version: 1, fields: [{ label: 'note', value: 'x', secret: false }] }, owner)).json().version, 2)
  assert.equal((await post('/admin/items/' + plain, { expected_version: 2, value: 'p2' }, owner)).json().version, 3)
  assert.equal((await post('/admin/items/' + plain + '/restore', { version: 1, expected_version: 3 }, owner)).json().version, 4)
  assert.deepEqual((await get('/admin/items/' + plain, owner)).json().fields, [])

  // A release signing key item holds the signing key document and nothing else.
  assert.equal((await post('/admin/items', { title: 'Signer', username: '', value: 'not a key', category: 'release_signing_key' }, owner)).statusCode, 422)
  assert.equal((await post('/admin/items', { title: 'Signer', username: '', value: JSON.stringify({ schema: releaseSigningSchema }), category: 'release_signing_key' }, owner)).statusCode, 200)
  // Limits: too many tags, an unknown category, an unknown field member.
  assert.equal((await post('/admin/items', { title: 'T', username: '', value: 'v', tags: Array(21).fill('t') }, owner)).statusCode, 422)
  assert.equal((await post('/admin/items', { title: 'T', username: '', value: 'v', category: 'bogus' }, owner)).statusCode, 422)
  assert.equal((await post('/admin/items', { title: 'T', username: '', value: 'v', fields: [{ label: 'a', value: 'b', secret: false, extra: 1 }] }, owner)).statusCode, 422)

  // Deleting the item deletes its fields, categories and tags.
  assert.equal((await api.inject({ method: 'DELETE', url: '/admin/items/' + id, headers: { cookie: owner } })).statusCode, 200)
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM item_docs WHERE item=?').get(id)?.n), 0)
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM item_meta WHERE item=?').get(id)?.n), 0)
})

test('the owner changes an item’s category, and the approvals listing names it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-category-')),
    api = service(dir)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, cookie = '') => api.inject({ method: 'POST', url, payload, headers: { cookie } })
  const get = (url: string, cookie = '') => api.inject({ url, headers: { cookie } })
  const login = async (token: string) => String((await post('/admin/login', { token })).headers['set-cookie']).split(';')[0]
  const owner = await login(readFileSync(join(dir, 'operator.token'), 'utf8'))
  const member = await login((await post('/admin/members', { role: 'editor', label: 'Writer' }, owner)).json().token)
  const id = (await post('/admin/items', { title: 'Old key', username: '', value: 'sk-old-0001' }, owner)).json().id
  const listed = async () => (await get('/admin/secret-access', owner)).json().items[0].category
  const change = (category: string, expected_version: number, who = owner) =>
    post('/admin/items/' + id, { category, expected_version }, who)

  assert.equal(await listed(), 'password')
  assert.equal((await change('api_credentials', 1, member)).statusCode, 403)
  assert.equal((await change('nonsense', 1)).statusCode, 422)
  assert.equal((await change('release_signing_key', 1)).statusCode, 422)
  assert.equal((await change('api_credentials', 1)).statusCode, 200)
  assert.equal(await listed(), 'api_credentials')
  // Back to a password, which is stored as no category at all.
  assert.equal((await change('password', 2)).statusCode, 200)
  assert.equal(await listed(), 'password')

  // A signing key document keeps the signing key category.
  const document = JSON.stringify({ schema: releaseSigningSchema })
  const signer = (await post('/admin/items', { title: 'Signer', username: '', value: document, category: 'release_signing_key' }, owner)).json().id
  const away = await post('/admin/items/' + signer, { category: 'password', expected_version: 1 }, owner)
  assert.equal(away.statusCode, 409, away.body)

  // A document saved before categories existed has none stored, and is still listed as what it is.
  const legacy = (await post('/admin/items', { title: 'Legacy signer', username: '', value: document }, owner)).json().id
  const listing = (await get('/admin/secret-access', owner)).json()
  assert.equal(listing.items.find((i: { id: string }) => i.id === legacy).category, 'release_signing_key')
  assert.ok(!JSON.stringify(listing).includes(releaseSigningSchema), 'no value is listed')
})

test('neither a new value nor a restore leaves the signing key label on an ordinary value', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-stale-')),
    api = service(dir)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, cookie = '') => api.inject({ method: 'POST', url, payload, headers: { cookie } })
  const get = (url: string, cookie = '') => api.inject({ url, headers: { cookie } })
  const owner = String(
    (await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') })).headers['set-cookie'],
  ).split(';')[0]
  const document = JSON.stringify({ schema: releaseSigningSchema })
  const id = (await post('/admin/items', { title: 'Key', username: '', value: 'sk-ordinary-0001' }, owner)).json().id
  const listed = async () => (await get('/admin/secret-access', owner)).json().items[0].category
  const edit = (body: object, expected_version: number) => post('/admin/items/' + id, { ...body, expected_version }, owner)

  assert.equal((await edit({ value: document, category: 'release_signing_key' }, 1)).statusCode, 200)
  const alone = await edit({ value: 'sk-ordinary-0002' }, 2)
  assert.equal(alone.statusCode, 422, alone.body)
  assert.equal(await listed(), 'release_signing_key')

  // Back to the ordinary value from before it was a signing key.
  const restored = await post('/admin/items/' + id + '/restore', { version: 1, expected_version: 2 }, owner)
  assert.equal(restored.statusCode, 200, restored.body)
  assert.equal(await listed(), 'password')
  assert.equal((await get('/admin/items/' + id, owner)).json().category, 'password')

  // Forward to the document again, then away from it, naming the new category in the same edit.
  assert.equal((await post('/admin/items/' + id + '/restore', { version: 2, expected_version: 3 }, owner)).statusCode, 200)
  assert.equal(await listed(), 'release_signing_key')
  assert.equal((await edit({ category: 'release_signing_key' }, 4)).statusCode, 200)
  assert.equal((await edit({ value: 'sk-ordinary-0003', category: 'api_credentials' }, 5)).statusCode, 200)
  assert.equal(await listed(), 'api_credentials')
})

test('structured signing input keeps the signing key out of the delivery and item metadata', async () => {
  const { itemBody, templates, signingFields } = await import('../app/item-templates.ts')
  const form = new FormData()
  const template = templates.find(t => t.category === 'release_signing_key')!
  for (const [name] of signingFields) form.set(name, 'synthetic-' + name)
  form.set('apple_p12_password', ' spaces matter ')
  form.set('title', 'Example')
  const result = itemBody(template, form)
  const { schema, ed25519_key, deliver } = JSON.parse(result.value)
  assert.equal(schema, releaseSigningSchema)
  assert.equal(ed25519_key, 'synthetic-ed25519_key')
  assert.equal(deliver.apple_p12_password, ' spaces matter ')
  assert.equal(Object.keys(deliver).length, 5)
  assert.ok(!JSON.stringify(deliver).includes(ed25519_key))
  assert.equal('fields' in result, false)
  form.delete('notary_key')
  assert.throws(() => itemBody(template, form))
})
