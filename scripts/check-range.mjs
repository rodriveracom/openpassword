import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { Client } from '../server/dostoevsky/index.js'

const dir = mkdtempSync(join(tmpdir(), 'range-'))
const token = randomBytes(32).toString('hex')
const child = spawn(
  join(process.env.OPENPASSWORD_NATIVE_BIN ?? 'native/target/debug', 'dostoevsky-gateway'),
  ['-listen', '127.0.0.1:0', '-data', dir, '-max-journal-mib', '16'],
  { env: { ...process.env, DOSTOEVSKY_TOKEN: token }, stdio: ['ignore', 'pipe', 'inherit'] },
)
const exit = once(child, 'exit')
try {
  const lines = createInterface({ input: child.stdout })
  const first = (await lines[Symbol.asyncIterator]().next()).value
  const port = /listening 127\.0\.0\.1:(\d+)/.exec(first)?.[1]
  assert.ok(port)
  const client = new Client('http://127.0.0.1:' + port, token)
  for (let i = 0; i < 80; i++)
    await client.publish('events', Buffer.from([0, i, 255]), { id: String(i), key: '+/λ' })
  const result = await client.readBatch('events', 0, 0n, 1000, 80)
  assert.equal(result.length, 80)
  for (let i = 0; i < 80; i++)
    assert.deepEqual(result[i], await client.read('events', 0, BigInt(i)))
  assert.deepEqual(await client.readBatch('events', 0, 80n, 10), [])
  console.log('PASS: 80 records, all fields match single reads, empty long poll')
} finally {
  child.kill('SIGTERM')
  await exit
  rmSync(dir, { recursive: true, force: true })
}
