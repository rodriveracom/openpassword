import test from 'node:test'
import assert from 'node:assert/strict'
import { service } from '../server/service.ts'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { envelope } from '../server/store.ts'

test('approval pages bound cold work, keep duplicate titles and authenticate conditional reads', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'picker-'))
  const api = service(dir),
    db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const login = await api.inject({
    method: 'POST',
    url: '/admin/login',
    payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') },
  })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  const seed = (
    await api.inject({
      method: 'POST',
      url: '/admin/items',
      headers: { cookie },
      payload: { title: 'zzz', username: '', value: 'synthetic' },
    })
  ).json().id
  const tenant = db.prepare('SELECT tenant FROM items WHERE id=?').get(seed)!.tenant
  db.prepare('DELETE FROM items WHERE id=?').run(seed)
  const { seal } = envelope(
    Buffer.from(readFileSync(join(dir, 'master.key'), 'utf8').trim(), 'hex'),
  )
  const insert = db.prepare('INSERT INTO items VALUES(?,?,?,?,?,?)')
  for (let n = 0; n < 103; n++) {
    const id = 'item' + String(n).padStart(3, '0')
    insert.run(id, tenant, n === 102 ? 'Z%_' : 'Same', '', seal('test', id), 0)
  }
  insert.run('other', 'foreign', 'Same', '', 'invalid', 0)
  const url = '/admin/secret-access?view=items'
  const get = (suffix = '', etag = '') =>
    api.inject({ url: url + suffix, headers: { cookie, 'if-none-match': etag } })
  const flags = () => db.prepare('SELECT count(*) n FROM item_derived_state').get()!.n
  const overview = (tag = '') =>
    api.inject({
      url: '/admin/secret-access?view=queue',
      headers: { cookie, 'if-none-match': tag },
    })
  const empty = await overview()
  assert.equal((await overview(empty.json().tag)).statusCode, 304)
  assert.equal(flags(), 0)
  db.prepare(
    "INSERT INTO secret_access(id,tenant,host,agent,key,name,purpose,hours,state,created) VALUES('pending',?,'host','agent','key','name','test',1,'waiting',?)",
  ).run(tenant, Date.now() - 86400000 + 60000)
  const pending = await overview(empty.json().tag)
  assert.equal(pending.json().requests[0].state, 'waiting')
  const original = Date.now
  try {
    const later = original() + 120000
    Date.now = () => later
    assert.equal((await overview(pending.json().tag)).json().requests[0].state, 'expired')
  } finally {
    Date.now = original
  }
  const first = await get()
  assert.equal(first.statusCode, 200, first.body)
  const tag = String(first.headers.etag)
  assert.equal(first.json().items.length, 50)
  assert.equal(flags(), 50)
  assert.equal((await get('', tag)).statusCode, 304)
  assert.notEqual((await api.inject({ url, headers: { 'if-none-match': tag } })).statusCode, 304)
  const second = await get('&after=' + first.json().next, tag)
  const third = await get('&after=' + second.json().next)
  assert.equal(third.json().next, null)
  const ids = [first, second, third].flatMap((r) => r.json().items.map((x: { id: string }) => x.id))
  assert.equal(new Set(ids).size, 103)
  assert.ok(!ids.includes('other'))
  assert.equal((await get('&prefix=z%25_', tag)).json().items.length, 1)
  assert.equal((await get('&after=other')).statusCode, 409)
  db.exec("UPDATE items SET title='changed' WHERE id='other'")
  assert.equal((await get('', tag)).statusCode, 304)
  db.exec("BEGIN; UPDATE items SET title='changed' WHERE id='item000';ROLLBACK")
  assert.equal((await get('', tag)).statusCode, 304)
  db.exec("INSERT INTO item_meta VALUES('item000','api_credentials')")
  const changed = await get('', tag)
  assert.equal(changed.statusCode, 200)
  assert.equal(changed.json().items[0].category, 'api_credentials')
  db.exec(
    "INSERT INTO item_versions SELECT id,1,title,username,envelope,'test',1 FROM items WHERE id='item000'",
  )
  assert.equal((await get('', changed.json().tag)).json().items[0].version, 2)
  assert.equal(
    (
      await api.inject({
        url: '/admin/secret-access?view=detail&item=item102',
        headers: { cookie },
      })
    ).json().items[0].id,
    'item102',
  )

  const sparse = await get('&category=api_credentials', tag)
  assert.deepEqual(
    sparse.json().items.map((item: { id: string }) => item.id),
    ['item000'],
  )
  assert.equal((await get('&category=api_credentials', sparse.json().tag)).statusCode, 304)
  assert.equal((await get('&category=ssh_key', sparse.json().tag)).statusCode, 200)
  const signer = JSON.stringify({ schema: 'openpassword.release-signing/1' })
  for (let n = 0; n < 130; n++) {
    const id = 'legacy' + String(n).padStart(3, '0')
    insert.run(id, tenant, 'Legacy ' + id, '', seal(n === 129 ? signer : 'test', id), 0)
  }
  const scoped = '&category=release_signing_key&prefix=Legacy'
  for (let n = 1; n <= 2; n++) {
    const progress = await get(scoped)
    assert.equal(progress.json().indexing, true)
    assert.equal(progress.headers.etag, undefined)
    assert.equal(flags(), 103 + 64 * n)
  }
  const result = await get(scoped)
  assert.equal(result.json().items[0].id, 'legacy129')
  assert.equal(result.json().next, null)
  db.prepare("UPDATE items SET envelope=? WHERE id='legacy129'").run(seal('ordinary', 'legacy129'))
  assert.deepEqual((await get(scoped, result.json().tag)).json().items, [])
  const page1 = (await get('&category=password')).json()
  const page2 = (await get('&category=password&after=' + page1.next)).json()
  assert.equal(new Set([...page1.items, ...page2.items].map((x) => x.id)).size, 100)
  assert.equal((await get('&category=bogus')).statusCode, 422)
  // A rename of the item a page was cut at is told to the caller, not skipped over.
  const cut = (await get()).json().next as string
  db.prepare("UPDATE items SET title='zz' WHERE id=?").run(cut.split('~')[0])
  const moved = await get('&after=' + cut)
  assert.equal(moved.statusCode, 409)
  assert.equal(moved.json().code, 'list_moved')
})
