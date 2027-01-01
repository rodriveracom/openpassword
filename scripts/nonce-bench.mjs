// Synthetic SQLite service cost only. No timer, queue, network or real money.
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const root = mkdtempSync(join(tmpdir(), 'op-batch-'))
const count = 8192
function run(size, trial) {
  const path = join(root, String(trial))
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE host_nonces(host TEXT,nonce TEXT,expires INTEGER,PRIMARY KEY(host,nonce));
    CREATE INDEX nonce_expiry ON host_nonces(expires);
    CREATE TABLE budget(id INTEGER PRIMARY KEY,balance INTEGER NOT NULL);
    INSERT INTO budget VALUES(1,4096);`)
  const claim = db.prepare('INSERT OR IGNORE INTO host_nonces VALUES(?,?,?)')
  const reserve = db.prepare('UPDATE budget SET balance=balance-1 WHERE id=1 AND balance>=1')
  const times = []
  let unique = 0,
    funded = 0
  const start = performance.now()
  for (let i = 0; i < count; i += size) {
    const begin = performance.now()
    db.exec('BEGIN IMMEDIATE')
    let admitted = 0,
      charged = 0
    for (let j = i; j < i + size; j++) {
      // Include adjacent duplicate attempts.
      const nonce = String(j % 4 === 3 ? j - 1 : j).padStart(22, '0')
      if (!claim.run('host', nonce, 60001).changes) continue
      admitted++
      charged += Number(reserve.run().changes)
    }
    db.exec('COMMIT')
    funded += charged
    unique += admitted
    times.push(performance.now() - begin)
  }
  const ms = performance.now() - start
  db.close()
  const reader = new DatabaseSync(path, { readOnly: true })
  assert.equal(unique, 6144)
  assert.equal(funded, 4096)
  assert.equal(reader.prepare('SELECT count(*) AS n FROM host_nonces').get().n, unique)
  assert.equal(reader.prepare('SELECT balance FROM budget').get().balance, 0)
  reader.close()
  times.sort((a, b) => a - b)
  console.log(
    JSON.stringify({
      size,
      count,
      unique,
      funded,
      ms,
      p99_group_ms: times[Math.floor(times.length * 0.99)],
    }),
  )
}
try {
  ;[1, 32, 32, 1].forEach(run)
} finally {
  rmSync(root, { recursive: true })
}
