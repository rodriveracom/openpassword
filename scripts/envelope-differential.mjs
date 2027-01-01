// Deterministic plaintext corpus. Ciphertexts use fresh randomness on both sides.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { itemFields } from '../server/item-fields.ts'
import { envelope } from '../server/store.ts'
const count = Number(process.argv[2] ?? 100000)
assert(Number.isSafeInteger(count) && count > 0 && count <= 1000000)
const codec = envelope(Buffer.alloc(32, 37))
const dir = mkdtempSync(join(tmpdir(), 'op-differential-'))
const child = spawn(
  join(process.env.CARGO_TARGET_DIR || 'native/target', 'debug/openpassword-conform'),
  [],
  {
    stdio: ['pipe', 'pipe', 'inherit'],
  },
)
const done = once(child, 'exit')
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
async function exchange(message) {
  child.stdin.write(JSON.stringify(message) + '\n')
  const result = await lines.next()
  assert(!result.done)
  const answer = JSON.parse(result.value)
  assert(answer.ok)
  return answer.result
}
let seed = 0x3ea9
function next() {
  seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
  return seed
}
function vector(i) {
  const edge = ['\u2028\u2029', '\uDEAD', '\uD800', 'a\u0000b', 'é', 'e\u0301', '🔑', '\n\t\r"\\']
  const numbers = [
    1e21,
    1e-7,
    -0,
    Number.MAX_SAFE_INTEGER,
    Number.MIN_VALUE,
    1e-6,
    1e20,
    Number.MAX_VALUE,
  ]
  const value = edge[i % edge.length] + String.fromCharCode(next() & 65535, next() >>> 16)
  let nested = { z: value, a: [i, numbers[i % numbers.length], null, false], 10: 'ten', 2: 'two' }
  for (let j = next() % 8; j > 0; j--) nested = { [String(next())]: [nested] }
  return nested
}
try {
  await exchange({ op: 'open', dir: join(dir, 'store') })
  for (let start = 0; start < count; start += 128) {
    const data = Array.from({ length: Math.min(128, count - start) }, (_, i) => vector(start + i))
    const out = await exchange({
      op: 'roundtrip_batch',
      body: data.map((v) => codec.seal(v, 'fuzz')),
    })
    assert.equal(out.length, data.length)
    for (let i = 0; i < data.length; i++) {
      const expected = JSON.stringify(data[i])
      assert.equal(out[i][0], expected, 'native plaintext at ' + (start + i))
      assert.equal(
        JSON.stringify(codec.open(out[i][1], 'fuzz')),
        expected,
        'TS read at ' + (start + i),
      )
    }
  }
  // Keep the original corpus sequence stable. Test mutations separately.
  const mutations = Math.min(count, 128)
  const db = new DatabaseSync(join(dir, 'store', 'vault.sqlite'))
  try {
    const docs = itemFields(db, codec.seal, codec.open)
    const fields = (n) => [
      {
        label: 'test',
        secret: true,
        value: JSON.stringify(vector(n)) + '\u2028\u2029' + String.fromCharCode(0xdead),
      },
    ]
    const pairs = Array.from({ length: mutations }, (_, i) => [fields(i), fields(i + 1)])
    const body = pairs.map(([before, edited], i) => {
      docs.write('mut-' + i, 1, { tags: ['test'], fields: before })
      return codec.seal(edited, 'mut-' + i + '/edit')
    })
    assert.equal((await exchange({ op: 'edit_restore_docs', body })).edited, mutations)
    for (const [i, [before, edited]] of pairs.entries()) {
      const id = 'mut-' + i
      for (const [version, expected] of [
        [1, before],
        [2, edited],
        [3, before],
      ]) {
        assert.deepEqual(docs.read(id, version, true), { tags: ['test'], fields: expected })
        const row = db
          .prepare('SELECT secret FROM item_docs WHERE item=? AND version=?')
          .get(id, version)
        assert.throws(() => codec.open(row.secret, id + '/fields/' + (version + 1)))
      }
    }
  } finally {
    db.close()
  }
  child.stdin.end()
  assert.equal((await done)[0], 0)
  console.log(
    JSON.stringify({
      vectors: count,
      mutations,
      seed: '3ea9',
      node: process.version,
      mismatches: 0,
    }),
  )
} finally {
  if (child.exitCode === null) child.kill()
  rmSync(dir, { recursive: true, force: true })
}
