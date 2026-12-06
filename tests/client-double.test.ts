import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenPassword } from '../packages/client/index.ts'
import { startDouble } from '../packages/client/double.ts'
import { service } from '../server/service.ts'

type Outcome = {
  status: string
  execution_id: string
  result?: unknown
  receipt?: { replayed?: boolean }
}
const status = (expected: number) => (error: unknown) =>
  (error as { status?: number }).status === expected

async function paired(t: { after(fn: () => unknown): void }) {
  let writes = 0
  const double = await startDouble({
    operations: {
      'example.items.list': { run: (args) => ({ items: [], asked: args }) },
      'example.items.create': { approval: true, run: () => ({ id: String(++writes) }) },
      'example.items.break': {
        approval: true,
        run: () => {
          throw Error('lost')
        },
      },
    },
  })
  t.after(() => double.close())
  const open = new OpenPassword(double.origin)
  const pair = await open.pair('test device')
  await assert.rejects(open.redeem(pair.device_code), status(428))
  double.approvePairing(pair.user_code)
  const tokens = await open.redeem(pair.device_code)
  return {
    double,
    tokens,
    client: new OpenPassword(double.origin, tokens.access_token),
    writes: () => writes,
  }
}

test('the shipped client pairs, lists, reads and replays against the double', async (t) => {
  const { double, client, tokens } = await paired(t)
  const [connection] = (await client.connections()) as {
    connection_id: string
    connection_revision: string
  }[]
  assert.equal(connection.connection_revision, '1')
  const read = () =>
    client.invoke(
      connection.connection_id,
      'example.items.list',
      { page: 1 },
      'key-read',
    ) as Promise<Outcome>
  const first = await read()
  assert.equal(first.status, 'confirmed')
  assert.equal(first.receipt?.replayed, undefined)
  const again = await read()
  assert.equal(again.execution_id, first.execution_id)
  assert.equal(again.receipt?.replayed, true)
  await assert.rejects(
    client.invoke(connection.connection_id, 'example.items.list', { page: 2 }, 'key-read'),
    status(400),
  )
  await assert.rejects(
    client.invoke(connection.connection_id, 'example.items.delete', {}, 'key-other'),
    status(403),
  )
  await assert.rejects(
    client.invoke(connection.connection_id, 'constructor', {}, 'key-proto'),
    status(403),
  )
  const kept = JSON.stringify(double.requests)
  assert.ok(!kept.includes(tokens.access_token) && !kept.includes(tokens.refresh_token))
  assert.equal(double.requests.at(-1)?.status, 403)
})

test('a write waits for approval, runs once, and a lost write stays uncertain', async (t) => {
  const { double, client, writes } = await paired(t)
  const write = (operation: string, key: string) =>
    client.invoke('con_example', operation, { title: 'one' }, key) as Promise<Outcome>
  const waiting = await write('example.items.create', 'key-write')
  assert.equal(waiting.status, 'approval_required')
  assert.equal((await write('example.items.create', 'key-write')).status, 'approval_required')
  assert.equal(writes(), 0)
  double.approve(waiting.execution_id)
  assert.equal((await write('example.items.create', 'key-write')).status, 'confirmed')
  assert.equal((await write('example.items.create', 'key-write')).receipt?.replayed, true)
  assert.equal(writes(), 1)
  const denied = await write('example.items.create', 'key-denied')
  double.deny(denied.execution_id)
  assert.equal((await write('example.items.create', 'key-denied')).status, 'refused')
  const broken = await write('example.items.break', 'key-broken')
  double.approve(broken.execution_id)
  assert.equal((await write('example.items.break', 'key-broken')).status, 'ambiguous')
  assert.equal((await write('example.items.break', 'key-broken')).status, 'ambiguous')
})

test('pauses, a changed binding, rotation and revocation are refused as a broker refuses them', async (t) => {
  const { double, client, tokens } = await paired(t)
  const expect = { external_identity: 'person@example.com', connection_revision: '1' }
  double.revise()
  await assert.rejects(
    client.invoke('con_example', 'example.items.list', {}, 'key-bound', expect),
    status(400),
  )
  double.pause(true)
  await assert.rejects(
    client.invoke('con_example', 'example.items.list', {}, 'key-paused'),
    status(423),
  )
  double.pause(false)
  const next = await client.refresh(tokens.refresh_token)
  await assert.rejects(client.connections(), status(401))
  await assert.rejects(client.refresh(tokens.refresh_token), status(401))
  const renewed = new OpenPassword(double.origin, next.access_token)
  await renewed.connections()
  const revoked = await fetch(double.origin + '/v1/device/revoke', {
    method: 'POST',
    headers: { 'OpenPassword-Protocol-Version': '1', Authorization: 'Bearer ' + next.access_token },
  })
  assert.equal(revoked.status, 204)
  await assert.rejects(renewed.connections(), status(401))
})

test('the double and the broker answer the same early requests alike', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-double-'))
  const broker = service(dir)
  const double = await startDouble({ operations: {} })
  t.after(async () => {
    await double.close()
    await broker.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const brokerOrigin = await broker.listen({ host: '127.0.0.1', port: 0 })
  const versioned = { 'OpenPassword-Protocol-Version': '1', 'Content-Type': 'application/json' }
  const cases: [string, RequestInit][] = [
    ['/v1/connections', {}],
    ['/v1/connections', { headers: versioned }],
    ['/v1/connections', { headers: { ...versioned, Authorization: 'Bearer unknown' } }],
    ['/v1/device/token', { method: 'POST', headers: versioned, body: '{"device_code":"unknown"}' }],
    [
      '/v1/device/token/refresh',
      { method: 'POST', headers: versioned, body: '{"refresh_token":"unknown"}' },
    ],
    ['/v1/device/authorizations', { method: 'POST', headers: versioned, body: '{}' }],
  ]
  for (const [path, init] of cases) {
    const [real, copy] = await Promise.all([
      fetch(brokerOrigin + path, init),
      fetch(double.origin + path, init),
    ])
    assert.equal(copy.status, real.status, path)
    assert.equal(
      copy.headers.get('openpassword-protocol-version'),
      real.headers.get('openpassword-protocol-version'),
    )
    assert.deepEqual(await copy.json(), await real.json(), path)
  }
})
