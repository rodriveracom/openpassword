// Synthetic legacy data. Measure the entire owner endpoint including JSON serialization.
import { service } from '../server/service.ts'
import { envelope } from '../server/store.ts'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const dir = mkdtempSync(join(tmpdir(), 'op-list-'))
const api = service(dir, 'http://localhost:4141')
const db = new DatabaseSync(join(dir, 'vault.sqlite'))
try {
  const login = await api.inject({
    method: 'POST',
    url: '/admin/login',
    payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') },
  })
  const headers = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const seed = (
    await api.inject({
      method: 'POST',
      url: '/admin/items',
      headers,
      payload: { title: 'zzz seed', username: '', value: 'fixture' },
    })
  ).json().id
  const tenant = db.prepare('SELECT tenant FROM items WHERE id=?').get(seed)!.tenant
  const { seal } = envelope(
    Buffer.from(readFileSync(join(dir, 'master.key'), 'utf8').trim(), 'hex'),
  )
  const insert = db.prepare('INSERT INTO items VALUES(?,?,?,?,?,?)')
  db.exec('BEGIN')
  for (let i = 1; i < 10000; i++) {
    const id = 'item-' + i
    insert.run(id, tenant, id, '', seal('synthetic', id), Date.now())
  }
  db.exec('COMMIT')
  let tag = ''
  for (let n = 0; n < 21; n++) {
    const start = performance.now()
    const res = await api.inject({
      url: '/admin/secret-access?view=items',
      headers: { ...headers, 'if-none-match': n % 2 ? tag : '' },
    })
    const ms = performance.now() - start
    assert.equal(res.statusCode, n % 2 ? 304 : 200)
    if (n % 2 === 0) {
      assert.equal(res.json().items.length, 50)
      tag = res.json().tag
    } else assert.equal(res.body, '')
    assert.equal(db.prepare('SELECT count(*) AS n FROM item_derived_state').get()!.n, 51)
    console.log(
      JSON.stringify({ n, ms, status: res.statusCode, bytes: Buffer.byteLength(res.body) }),
    )
  }
} finally {
  db.close()
  await api.close()
  rmSync(dir, { recursive: true, force: true })
}
