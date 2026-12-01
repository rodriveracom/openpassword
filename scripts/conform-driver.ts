// The driver for this implementation: one JSON request per input line, one JSON reply per output line, until end of
// input. See contracts/v1/README.md. Synthetic data only.
import { createInterface } from 'node:readline'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { heldSocket, ListenError } from '../server/listen.ts'
import { foreignSocket } from '../tests/fixtures/foreign-socket.ts'
import { releaseOf, stageOf } from '../server/hold.ts'
import { HandoverError } from '../server/handover.ts'
import type { Release } from '../server/release.ts'
import { OperatorTokenError, StoreFormatError } from '../server/store.ts'
import { repeatedStop } from '../tests/fixtures/repeated-stop.ts'

let api: ReturnType<typeof service> | undefined
let home = ''
let savedToken = ''
// Replies are the only thing on standard output.
console.log = console.warn = (...parts: unknown[]) => void process.stderr.write(parts.join(' ') + '\n')

// `handover` opens a broker that can hand over, with its directory beside the store.
function start(how?: string) {
  if (how !== 'handover') return service(home)
  return service(home, undefined, undefined, undefined, undefined, {
    held: true,
    handover: { dir: home + '-handover' },
  })
}
async function handle(q: any) {
  if (q.op === 'open') {
    home = q.dir
    api = start()
    await api.ready()
    return {}
  }
  if (q.op === 'reopen') {
    await api?.close()
    api = undefined
    try {
      const next = start(q.how)
      await next.ready()
      api = next
    } catch (e) {
      if (!(e instanceof StoreFormatError || e instanceof OperatorTokenError)) throw e
      return { refused: e.code }
    }
    return { refused: null }
  }
  if (q.op === 'listen_plan') {
    const env = {
      LISTEN_PID: q.listen_pid === 'self' ? String(process.pid) : q.listen_pid === 'other' ? '1' : undefined,
      LISTEN_FDS: q.listen_fds,
    }
    try {
      return { held: heldSocket(env, process.pid), refused: null }
    } catch (e) {
      if (!(e instanceof ListenError)) throw e
      return { held: false, refused: e.code }
    }
  }
  if (q.op === 'hold_stage') return { attempt: null, ...stageOf(q.text ?? null) }
  if (q.op === 'release_request') return { attempt: releaseOf(q.text) ?? null }
  // Runs a broker process of its own.
  if (q.op === 'repeated_stop') return await repeatedStop()
  if (q.op === 'foreign_socket') return await foreignSocket()
  if (q.op === 'writer') {
    const db = new DatabaseSync(join(home, 'vault.sqlite'))
    try {
      if (q.set !== undefined) db.prepare('UPDATE store_format SET writer=? WHERE id=1').run(q.set)
      return { writer: String(db.prepare('SELECT writer FROM store_format WHERE id=1').get()!.writer) }
    } finally {
      db.close()
    }
  }
  if (q.op === 'operator_token') {
    // Replaces the token with unusable text, or puts the saved one back.
    const file = join(home, 'operator.token')
    if (q.how === 'damage') {
      savedToken = readFileSync(file, 'utf8')
      writeFileSync(file, 'unusable')
    } else if (q.how === 'restore') writeFileSync(file, savedToken)
    else throw Error('Unknown change')
    return {}
  }
  if (q.op === 'damage_format') {
    const db = new DatabaseSync(join(home, 'vault.sqlite'))
    try {
      const row = "1,1,'0.0.0',1"
      db.exec('DROP TABLE store_format')
      if (q.how === 'extra_row')
        db.exec('CREATE TABLE store_format(id INTEGER,level INTEGER,writer TEXT,written INTEGER);' +
          'INSERT INTO store_format VALUES(' + row + '),(2,1,\'0.0.0\',1)')
      else if (q.how === 'missing_column')
        db.exec('CREATE TABLE store_format(id INTEGER,level INTEGER);INSERT INTO store_format VALUES(1,1)')
      else if (q.how === 'unsafe_level')
        db.exec('CREATE TABLE store_format(id,level,writer,written);INSERT INTO store_format VALUES(1,1e300,\'0.0.0\',1)')
      else throw Error('Unknown damage')
      return {}
    } finally {
      db.close()
    }
  }
  if (q.op === 'format' || q.op === 'set_format') {
    const db = new DatabaseSync(join(home, 'vault.sqlite'))
    try {
      if (q.op === 'set_format') {
        if (q.level === null) db.exec('DROP TABLE store_format')
        else db.prepare('UPDATE store_format SET level=? WHERE id=1').run(q.level)
        return {}
      }
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_format'").get())
        return { level: null, writer_recorded: false }
      const row = db.prepare('SELECT level,writer FROM store_format WHERE id=1').get()!
      return { level: Number(row.level), writer_recorded: !!row.writer }
    } finally {
      db.close()
    }
  }
  if (!api) throw Error('Nothing is open')
  if (q.op === 'sign_in') {
    const r = await api.inject({
      method: 'POST',
      url: '/admin/login',
      payload: { token: readFileSync(join(home, 'operator.token'), 'utf8') },
    })
    if (r.statusCode !== 200) throw Error('Sign-in refused')
    return { cookie: String(r.headers['set-cookie']).split(';')[0] }
  }
  if (q.op === 'release') {
    try {
      const released = await api.getDecorator<Release>('release')()
      await released.finished
      return { running: released.running, refused: null }
    } catch (e) {
      if (!(e instanceof HandoverError)) throw e
      return { running: null, refused: e.code }
    }
  }
  if (q.op === 'drain') {
    api.getDecorator<() => void>('beginDrain')()
    return {}
  }
  // Both look at the store itself: the table is part of the contract.
  if (q.op === 'age_writes' || q.op === 'kept_writes') {
    const db = new DatabaseSync(join(home, 'vault.sqlite'))
    try {
      if (q.op === 'age_writes') {
        db.prepare('UPDATE console_writes SET at=at-?').run(q.seconds * 1000)
        return {}
      }
      const row = db
        .prepare("SELECT count(*) AS claims, count(NULLIF(response,'')) AS answers FROM console_writes")
        .get()!
      return { claims: Number(row.claims), answers: Number(row.answers) }
    } finally {
      db.close()
    }
  }
  if (q.op === 'call') {
    const r = await api.inject({
      method: q.method,
      url: q.path,
      headers: {
        ...(q.cookie === undefined ? {} : { cookie: q.cookie }),
        ...(q.key === undefined ? {} : { 'idempotency-key': q.key }),
        ...q.headers,
      },
      ...(q.body === undefined ? {} : { payload: q.body }),
    })
    const body = r.json()
    return {
      status: r.statusCode,
      code: body?.code ?? null,
      replayed: r.headers['openpassword-replayed'] === 'true',
      body,
    }
  }
  throw Error('Unknown operation')
}
for await (const line of createInterface({ input: process.stdin })) {
  let reply: object
  try {
    reply = { ok: true, result: await handle(JSON.parse(line)) }
  } catch (e) {
    reply = { ok: false, error: 'other', message: (e as Error).message }
  }
  process.stdout.write(JSON.stringify(reply) + '\n')
}
await api?.close()
