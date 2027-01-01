import test from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '../server/dostoevsky/index.js'

test('legacy value-only gateways fall back to a single verified record, malformed records1 fails closed', async (t) => {
  const client = new Client('http://127.0.0.1:5555', 'test')
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  let calls = 0
  let mode = 'old'
  globalThis.fetch = async (url) => {
    calls++
    if (String(url).includes('/read?'))
      return new Response('legacy', {
        headers: {
          'Dostoevsky-Partition': '0',
          'Dostoevsky-Offset': '7',
          'Dostoevsky-ID': '9',
          'Dostoevsky-Key': '',
          'Dostoevsky-Time': '2026-01-01T00:00:00Z',
        },
      })
    if (mode === 'old') return new Response('value only')
    if (mode === 'unauthorized') return new Response('', { status: 401 })
    const data = Buffer.alloc(24)
    data.writeBigInt64BE(mode === 'gap' ? 9n : 7n)
    if (mode === 'length') data.writeUInt32BE(0xffffffff, 8)
    return new Response(data, {
      headers: {
        'Dostoevsky-Format': mode === 'unknown' ? 'other' : 'records1',
        'Dostoevsky-Count': mode === 'count' ? '257' : '1',
      },
    })
  }
  const one = await client.readBatch('events', 0, 7n)
  assert.equal(one[0].id, '9')
  assert.equal(calls, 2)
  for (mode of ['gap', 'count', 'length', 'unknown', 'time', 'unauthorized']) {
    const before: number = calls
    await assert.rejects(client.readBatch('events', 0, 7n))
    assert.equal(calls, before + 1)
  }
})
