import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { AsyncLocalStorage } from 'node:async_hooks'
import { admissionWriter } from '../server/admission.ts'
import { Refusal } from '../server/refusal.ts'
import { diagnostic, tail, cliFailure, bridgeReady } from '../scripts/cli-diagnostics.ts'
import { spawn } from 'node:child_process'

test('one writer checks live policy, spends refused nonces and only replies after commit', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE claims(id); CREATE TABLE charges(id); CREATE TABLE paused(id)')
  const queue = admissionWriter(db, 4, 4)
  const context = new AsyncLocalStorage<number>()
  const submit = (n: number) =>
    context.run(n, () =>
      queue(
        () => {
          assert.equal(context.getStore(), n)
          assert.ok(db.isTransaction)
          db.prepare('INSERT INTO claims VALUES(?)').run(n)
          if (db.prepare('SELECT id FROM paused WHERE id=?').get(n))
            throw new Refusal(423, 'Paused')
          return n
        },
        (id) => {
          db.prepare('INSERT INTO charges VALUES(?)').run(id)
          if (id === 2) throw new Refusal(402, 'Refused')
          return id
        },
      ).then((id) => {
        assert.ok(!db.isTransaction)
        return id
      }),
    )
  const all = Promise.allSettled([1, 2, 3, 4, 5].map(submit))
  db.exec('INSERT INTO paused VALUES(3)')
  const states = await all
  assert.deepEqual(
    states.map((r) => (r.status === 'fulfilled' ? r.value : r.reason.statusCode)),
    [1, 402, 423, 4, 503],
  )
  assert.deepEqual(
    db
      .prepare('SELECT id FROM claims')
      .all()
      .map((r) => r.id),
    [1, 2, 3, 4],
  )
  assert.deepEqual(
    db
      .prepare('SELECT id FROM charges')
      .all()
      .map((r) => r.id),
    [1, 4],
  )
  db.exec(
    "CREATE TRIGGER broken AFTER INSERT ON charges WHEN NEW.id=7 BEGIN SELECT RAISE(ABORT,'storage'); END",
  )
  assert.deepEqual(
    (await Promise.allSettled([submit(6), submit(7)])).map((r) => r.status),
    ['rejected', 'rejected'],
  )
  assert.equal(db.prepare('SELECT count(*) n FROM claims').get()!.n, 4)
})
test('one request that raises an unexpected error does not fail its group', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE claims(id); CREATE TABLE charges(id)')
  const queue = admissionWriter(db)
  const submit = (n: number, broken?: 'authorize' | 'reserve') =>
    queue(
      () => {
        db.prepare('INSERT INTO claims VALUES(?)').run(n)
        if (broken === 'authorize') throw new RangeError('too deep')
        return n
      },
      (id) => {
        db.prepare('INSERT INTO charges VALUES(?)').run(id)
        if (broken === 'reserve') throw new RangeError('too deep')
        return id
      },
    )
  const states = await Promise.allSettled([
    submit(1),
    submit(2, 'authorize'),
    submit(3, 'reserve'),
    submit(4),
  ])
  assert.deepEqual(
    states.map((r) => r.status),
    ['fulfilled', 'rejected', 'rejected', 'fulfilled'],
  )
  const ids = (table: string) =>
    db
      .prepare('SELECT id FROM ' + table)
      .all()
      .map((r) => r.id)
  assert.deepEqual(ids('claims'), [1, 3, 4])
  assert.deepEqual(ids('charges'), [1, 4])
})
test('CLI errors include exit code and bounded diagnostic without secrets', async () => {
  const raw = tail('secret', Buffer.from('x'.repeat(9000) + ' Authorization: Bearer secret\nEPERM'))
  assert.ok(Buffer.byteLength(raw) <= 8192)
  const error = cliFailure(Object.assign(Error('private argv'), { code: 7 }), raw)
  assert.match(error.message, /exit 7.*EPERM/)
  assert.doesNotMatch(error.message, /secret|private/)
  assert.equal(diagnostic('token=secret'), 'no recognized diagnostic')
  const child = spawn(process.execPath, [
    '-e',
    "console.error('EPERM Host bridge could not listen.');process.exitCode=1",
  ])
  await assert.rejects(bridgeReady(child), /exit 1.*EPERM/)
})
test('bounded admission expires before consuming proof', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let now = 0,
    claims = 0
  const submit = admissionWriter(db, 32, 256, () => now)
  const send = (size = 10) =>
    submit(
      () => ++claims,
      (x) => x,
      size,
    )
  const burst = Array.from({ length: 256 }, () => send())
  await assert.rejects(send(), /queue full/)
  assert.equal((await Promise.all(burst)).length, 256)
  const slow = send(32 * 1024 * 1024)
  await assert.rejects(send(), /queue full/)
  now = 250
  await assert.rejects(slow, /expired/)
  assert.equal(claims, 256)
  assert.equal(await send(), 257)
})
