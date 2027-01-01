import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { service } from '../server/service.ts'
import { engines } from '../server/engines.ts'
import { installEngineSchema } from '../server/engine-schema.ts'
import { Client } from '../server/dostoevsky/index.js'
const dir = mkdtempSync(join(tmpdir(), 'subscriber-'))
await service(dir).close()
const db = new DatabaseSync(join(dir, 'vault.sqlite'))
installEngineSchema(db)
db.exec('BEGIN')
const add = db.prepare("INSERT INTO engine_events(kind,source) VALUES('meter',?)")
for (let i = 0; i < 1024; i++) add.run(i)
db.exec('COMMIT')
let reads = 0
const real = Client.prototype.readBatch
Client.prototype.readBatch = async function (...args) {
  const result = await real.apply(this, args)
  reads += result.length
  return result
}
const supervisor = engines(
  db,
  resolve(process.env.OPENPASSWORD_NATIVE_BIN ?? 'native/target/debug'),
  () => {},
  () => {},
)
try {
  const remaining = () => db.prepare('SELECT count(*) n FROM engine_events').get()!.n
  for (let i = 0; i < 300 && remaining(); i++) await delay(50)
  assert.equal(remaining(), 0)
  assert.ok(reads >= 16)
  console.log(
    'PASS: production subscriber acknowledged 1024 entries through',
    reads,
    'gateway records',
  )
} finally {
  await supervisor.close()
  Client.prototype.readBatch = real
  db.close()
  rmSync(dir, { recursive: true, force: true })
}
