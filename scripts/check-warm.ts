import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { envelope } from '../server/store.ts'
const dir = mkdtempSync(join(tmpdir(), 'warm-'))
let api = service(dir)
const db = new DatabaseSync(join(dir, 'vault.sqlite'))
try {
  const login = await api.inject({
    method: 'POST',
    url: '/admin/login',
    payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') },
  })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  await api.inject({
    method: 'POST',
    url: '/admin/items',
    headers: { cookie },
    payload: { title: 'seed', username: '', value: 'seed' },
  })
  const tenant = db.prepare('SELECT tenant FROM items').get()!.tenant
  const { seal } = envelope(
    Buffer.from(readFileSync(join(dir, 'master.key'), 'utf8').trim(), 'hex'),
  )
  const insert = db.prepare('INSERT INTO items VALUES(?,?,?,?,?,?)')
  db.exec('BEGIN;DELETE FROM items')
  for (let i = 0; i < 520; i++) {
    const id = 'i' + i
    insert.run(
      id,
      tenant,
      'same',
      '',
      // seal writes JSON, where JavaScript keeps an unpaired surrogate as an escape.
      seal(
        i === 519
          ? '{"schema":"openpassword.release-signing/1","note":"\\ud800"}'
          : i === 518
            ? 'synthetic\ud800'
            : 'synthetic',
        id,
      ),
      0,
    )
  }
  db.exec('DELETE FROM picker_entries;DELETE FROM picker_progress;COMMIT')
  await api.close()
  api = service(dir)
  const count = () => db.prepare('SELECT count(*) n FROM picker_entries').get()!.n
  assert.equal(count(), 0)
  const first = await api.inject({
    url: '/admin/secret-access?view=items&category=password',
    headers: { cookie },
  })
  assert.equal(first.json().indexing, true, first.body)
  assert.equal(count(), 256)
  db.exec("UPDATE items SET title='A' WHERE id='i519'")
  await api.close()
  const warm = () =>
    JSON.parse(
      execFileSync(
        join(process.env.OPENPASSWORD_NATIVE_BIN ?? 'native/target/debug', 'openpassword'),
        ['admin', 'warm-projections', dir],
        { encoding: 'utf8' },
      ),
    )
  assert.deepEqual(warm(), { rows: 520, classified: 520 })
  assert.deepEqual(warm(), { rows: 520, classified: 0 })
  assert.equal(count(), 520)
  assert.equal(
    db.prepare("SELECT category FROM picker_entries WHERE id='i519'").get()!.category,
    'release_signing_key',
  )
  console.log(
    'PASS: cold reopen, bounded metadata, move, offline classification and idempotent retry',
  )
} finally {
  db.close()
  await api.close()
  rmSync(dir, { recursive: true, force: true })
}
