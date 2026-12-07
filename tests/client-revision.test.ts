// The direct client treats an empty connector revision as the command line and MCP do: refused, never dropped.
import test from 'node:test'
import assert from 'node:assert/strict'
import { OpenPassword } from '../packages/client/index.ts'

test('an empty connector revision is refused before anything is sent', async (t) => {
  const bodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response('{}', { headers: { 'openpassword-protocol-version': '1' } })
  })
  const client = new OpenPassword('https://vault.example.com', 'token-example')
  await assert.rejects(client.invoke('con_1', 'github.user.get', {}, 'key-1', undefined, ''), /must not be empty/)
  assert.equal(bodies.length, 0)
  // A stated revision and an absent one both go out as given.
  await client.invoke('con_1', 'github.user.get', {}, 'key-2', undefined, '3')
  await client.invoke('con_1', 'github.user.get', {}, 'key-3')
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0].connector_revision, '3')
  assert.equal(bodies[0].idempotency_key, 'key-2')
  assert.equal('connector_revision' in bodies[1], false)
  assert.equal(bodies[1].idempotency_key, 'key-3')
})
