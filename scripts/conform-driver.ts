// The driver for this implementation: one JSON request per input line, one JSON reply per output line, until end of
// input. See contracts/v1/README.md. Synthetic data only.
import { createInterface } from 'node:readline'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { billing } from '../server/billing.ts'
import { Refusal } from '../server/refusal.ts'
import { service } from '../server/service.ts'
import { heldSocket, ListenError } from '../server/listen.ts'
import { foreignSocket } from '../tests/fixtures/foreign-socket.ts'
import { releaseOf, stageOf } from '../server/hold.ts'
import { HandoverError } from '../server/handover.ts'
import type { Release } from '../server/release.ts'
import { itemFields } from '../server/item-fields.ts'
import { envelope, OperatorTokenError, StoreFormatError } from '../server/store.ts'
import { repeatedStop } from '../tests/fixtures/repeated-stop.ts'

let api: ReturnType<typeof service> | undefined
let home = ''
let savedToken = ''
// Two enrolled hosts and a bound grant, for the cases that speak as a requester or as a keeper.
let fixture: { hosts: Record<string, { id: string; key: KeyObject }>; bearer: string } | undefined
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const origin = 'http://localhost:3000'
let linkedinReply: 'created' | 'lost' | 'bad_receipt' | 'wrong_status' | undefined
const linkedinRequests: unknown[] = []
const linkedinTransport: typeof fetch = async (input, init) => {
  if (String(input) !== 'https://api.linkedin.com/rest/posts' || init?.method !== 'POST')
    throw Error('Unexpected provider request')
  linkedinRequests.push(JSON.parse(String(init.body)))
  const reply = linkedinReply
  linkedinReply = undefined
  if (!reply || reply === 'lost') throw Error('LinkedIn fixture lost the response')
  return new Response(null, {
    status: reply === 'wrong_status' ? 200 : 201,
    headers: { 'x-restli-id': reply === 'bad_receipt' ? 'invalid' : 'urn:li:share:123' },
  })
}
let connectorClock: number | undefined
let connectorAuth: { connection: string; access: string; cookie: string } | undefined
let connectorSequence = 0
let connectorProvider: 'telegram' | 'twilio' | undefined
let providerReplies: { status: number; body: unknown }[] = []
const providerRequests: object[] = []
const connectorTransport: typeof fetch = async (input, init) => {
  const url = new URL(String(input))
  if (connectorProvider === 'telegram' && url.origin === 'https://api.telegram.org') {
    providerRequests.push({
      method: init?.method,
      action: url.pathname.split('/').at(-1),
      json: JSON.parse(String(init?.body)),
    })
  } else if (connectorProvider === 'twilio' && url.origin === 'https://api.twilio.com') {
    providerRequests.push(
      url.searchParams.has('PageToken')
        ? { method: init?.method, path_and_query: url.pathname + url.search }
        : {
            method: init?.method,
            path: url.pathname,
            ...(url.search ? { query: Object.fromEntries(url.searchParams) } : {}),
            // A send's form fields, never its credential.
            ...(typeof init?.body === 'string'
              ? { form: Object.fromEntries(new URLSearchParams(init.body)) }
              : {}),
          },
    )
  } else {
    throw Error('Unexpected provider destination')
  }
  const response = providerReplies.shift()
  if (!response) throw Error('Unexpected provider request')
  return Response.json(response.body, { status: response.status })
}
// LinkedIn posts go to the LinkedIn fixture; every other provider request goes to the connector fixture.
const transport: typeof fetch = async (input, init) =>
  String(input) === 'https://api.linkedin.com/rest/posts'
    ? linkedinTransport(input, init)
    : connectorTransport(input, init)
// Replies are the only thing on standard output.
console.log = console.warn = (...parts: unknown[]) =>
  void process.stderr.write(parts.join(' ') + '\n')

// `handover` opens a broker that can hand over, with its directory beside the store.
function start(how?: string) {
  if (how !== 'handover')
    return service(home, undefined, transport, undefined, undefined, {
      connectorReadClock: () => connectorClock ?? Date.now(),
      sendClock: () => connectorClock ?? Date.now(),
    })
  return service(home, undefined, transport, undefined, undefined, {
    held: true,
    handover: { dir: home + '-handover' },
  })
}
async function handle(q: any): Promise<any> {
  if (q.op === 'open') {
    home = q.dir
    api = start()
    await api.ready()
    return {}
  }
  if (q.op === 'admission_group' || q.op === 'admission_read') {
    const db = new DatabaseSync(join(home, 'vault.sqlite'))
    try {
      if (q.op === 'admission_read')
        return db
          .prepare(
            `SELECT available,
        (SELECT count(*) FROM host_nonces WHERE host='fixture') AS claims,
        (SELECT count(*) FROM model_charges WHERE grant_id='fixture' AND reserved=5 AND state IN ('reserved','held')) AS charges,
        (SELECT count(*) FROM engine_events e JOIN engine_accounting a USING(seq)
         JOIN model_charges c ON c.rowid=a.source WHERE e.kind='meter' AND a.kind='meter' AND e.source=a.source
         AND a.state='reserved' AND a.reserved=5 AND c.grant_id='fixture') AS outbox
         FROM model_budgets WHERE grant_id='fixture'`,
          )
          .get()
      const meter = billing(db)
      db.exec('BEGIN IMMEDIATE')
      const outcomes = []
      for (const nonce of ['a', 'a', 'b', 'b']) {
        if (
          !db
            .prepare("INSERT OR IGNORE INTO host_nonces VALUES('fixture',?,?)")
            .run(nonce, Date.now() + 60000).changes
        ) {
          outcomes.push('replay')
          continue
        }
        db.exec('SAVEPOINT debit')
        try {
          if (!meter.claimEmbedding('fixture', nonce, 1, 1)) throw Error('Missing budget')
          outcomes.push('reserved')
        } catch (error) {
          if (!(error instanceof Refusal) || error.statusCode !== 402) throw error
          db.exec('ROLLBACK TO debit')
          outcomes.push('insufficient')
        }
        db.exec('RELEASE debit')
      }
      db.exec('COMMIT')
      return { outcomes }
    } finally {
      db.close()
    }
  }
  if (q.op === 'write_doc' || q.op === 'read_doc') {
    const db = new DatabaseSync(join(home, 'vault.sqlite'))
    try {
      const codec = envelope(Buffer.alloc(32, 37))
      const docs = itemFields(db, codec.seal, codec.open)
      if (q.op === 'write_doc') {
        docs.write('fixture', 1, { tags: ['test'], fields: JSON.parse(q.text) })
        return {}
      }
      const doc = docs.read('fixture', 2, true)
      return { text: JSON.stringify(doc.fields), tag: doc.tags[0] }
    } finally { db.close() }
  }
  if (q.op === 'seal_fixture' || q.op === 'read_fixture') {
    const codec = envelope(Buffer.alloc(32, 37))
    const path = join(home, 'synthetic-envelope')
    if (q.op === 'read_fixture') return { text: JSON.stringify(codec.open(readFileSync(path, 'utf8'), 'fixture')) }
    writeFileSync(path, codec.seal(JSON.parse(q.text), 'fixture'), { mode: 0o600 })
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
  if (q.op === 'linkedin_reply') {
    if (!['created', 'lost', 'bad_receipt', 'wrong_status'].includes(q.how))
      throw Error('Unknown LinkedIn fixture reply')
    linkedinReply = q.how
    return {}
  }
  if (q.op === 'linkedin_requests') return { requests: linkedinRequests }
  if (q.op === 'sign_in') {
    const r = await api.inject({
      method: 'POST',
      url: '/admin/login',
      payload: { token: readFileSync(join(home, 'operator.token'), 'utf8') },
    })
    if (r.statusCode !== 200) throw Error('Sign-in refused')
    return { cookie: String(r.headers['set-cookie']).split(';')[0] }
  }
  if (q.op === 'connector_setup') {
    const { cookie } = (await handle({ op: 'sign_in' })) as { cookie: string }
    const fixture = q.setup
    connectorClock = fixture.now ? Date.parse(fixture.now) : undefined
    connectorProvider = fixture.allowed_chat_ids ? 'telegram' : 'twilio'
    const connection = await handle({
      op: 'call',
      cookie,
      method: 'POST',
      path: '/admin/connections',
      body: {
        provider: connectorProvider,
        label: 'Example connection',
        external_identity: 'example',
        secret:
          connectorProvider === 'telegram'
            ? '123456:' + 'x'.repeat(35)
            : fixture.account_id + ':example',
        resources: [
          ...(fixture.allowed_chat_ids?.map(String) ??
            fixture.configured_senders ??
            (fixture.configured_sender ? [fixture.configured_sender] : [])),
          ...(fixture.templates ?? []),
        ],
      },
    })
    if (connection.status !== 200) throw Error('Fixture connection refused')
    const id = connection.body.connection_id
    const grant = await handle({
      op: 'call',
      cookie,
      method: 'POST',
      path: '/admin/grants',
      body: {
        label: 'Example reader',
        connection_id: id,
        operations: fixture.operations,
        hours: 1,
        ...(fixture.send_limit === undefined ? {} : { send_limit: fixture.send_limit }),
      },
    })
    if (grant.status !== 200) throw Error('Fixture grant refused')
    connectorAuth = { connection: id, access: grant.body.access_token, cookie }
    return {}
  }
  // Moves the fixture clock, for example across a UTC midnight.
  if (q.op === 'connector_clock') {
    connectorClock = Date.parse(q.now)
    return {}
  }
  if (q.op === 'connector_call') {
    if (!connectorAuth) throw Error('Missing connector fixture')
    providerReplies = [...q.provider_responses]
    providerRequests.length = 0
    const key = q.key ?? 'fixture-' + ++connectorSequence
    const invoke = () =>
      handle({
        op: 'call',
        method: 'POST',
        path: '/v1/operations/' + q.operation + ':invoke',
        headers: {
          'openpassword-protocol-version': '1',
          authorization: 'Bearer ' + connectorAuth!.access,
        },
        body: {
          connection_id: connectorAuth!.connection,
          operation_id: q.operation,
          arguments: q.arguments,
          idempotency_key: key,
        },
      })
    let r = await invoke()
    // `approve`: the owner approves the pending request, then the caller asks again under the same key.
    const approval_required = r.body.status === 'approval_required'
    if (q.approve && approval_required) {
      const decided = await handle({
        op: 'call',
        cookie: connectorAuth.cookie,
        method: 'POST',
        path: '/admin/approvals/' + r.body.execution_id,
        body: { approve: true },
      })
      if (decided.status !== 200) throw Error('Fixture approval refused')
      r = await invoke()
    }
    if (providerReplies.length) throw Error('Unused provider replies')
    return {
      status: r.status,
      outcome: r.body.status ?? null,
      approval_required,
      result: r.body.result ?? null,
      refusal: r.body.normalized_error?.message ?? null,
      replayed: r.body.receipt?.replayed ?? false,
      provider_requests: providerRequests,
    }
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
  // The store as it stands once a keeper and a requester host are enrolled and a grant is bound to the second.
  if (q.op === 'ssh_setup') {
    const login = await api.inject({
      method: 'POST',
      url: '/admin/login',
      payload: { token: readFileSync(join(home, 'operator.token'), 'utf8') },
    })
    const cookie = String(login.headers['set-cookie']).split(';')[0]
    const made = await api.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: { cookie },
      payload: { provider: 'github_read', label: 'fixture', external_identity: 'example', secret: 'synthetic' },
    })
    const bearer = randomBytes(32).toString('base64url'),
      grant = randomUUID(),
      hosts: Record<string, { id: string; key: KeyObject }> = {}
    const db = new DatabaseSync(join(home, 'vault.sqlite'))
    try {
      for (const role of ['requester', 'keeper']) {
        const pair = generateKeyPairSync('ed25519'),
          id = randomUUID()
        db.prepare('INSERT INTO cli_hosts(id,tenant,label,expires,pub) VALUES(?,?,?,?,?)').run(
          id, 'default', role, Date.now() + 600000, String(pair.publicKey.export({ format: 'jwk' }).x),
        )
        hosts[role] = { id, key: pair.privateKey }
      }
      const until = Date.now() + 3600000
      db.prepare('INSERT INTO grants VALUES(?,?,?,?,?,?,?,?,?,1)').run(
        grant, 'default', 'fixture', made.json().connection_id, '[]', until, sha(bearer), sha(bearer + '.refresh'), until,
      )
      db.prepare('INSERT INTO host_grants VALUES(?,?)').run(grant, hosts.requester.id)
    } finally {
      db.close()
    }
    fixture = { hosts, bearer }
    return { cookie, grant, requester: hosts.requester.id, keeper: hosts.keeper.id }
  }
  // What the console does for the owner after a passkey: the request is approved, as its lease would begin.
  // A time that many seconds from now, on a whole second, as text and as a number of seconds.
  if (q.op === 'later') {
    const end = Math.floor(Date.now() / 1000) + Number(q.seconds)
    return { at: new Date(end * 1000).toISOString(), end }
  }
  if (q.op === 'ssh_approve') {
    const db = new DatabaseSync(join(home, 'vault.sqlite'))
    try {
      const row = db.prepare('SELECT intent FROM ssh_requests WHERE id=?').get(q.id)!
      const t = Date.now()
      db.prepare("UPDATE ssh_requests SET state='approved',approved_at=?,ready_by=?,lease_end=? WHERE id=? AND state='requested'")
        .run(t, t + 120000, t + JSON.parse(String(row.intent)).lease_seconds * 1000, q.id)
      return {}
    } finally {
      db.close()
    }
  }
  if (q.op === 'call') {
    const proof: Record<string, string> = {}
    if (q.as !== undefined) {
      const host = fixture!.hosts[q.as]
      const body = q.body === undefined ? '' : JSON.stringify(q.body),
        bearer = q.as === 'requester' ? 'Bearer ' + fixture!.bearer : '',
        time = String(Date.now()),
        nonce = randomBytes(16).toString('base64url')
      const fingerprint = sha(JSON.stringify([origin, q.method, q.path, sha(bearer), sha(body)]))
      const signature = sign(
        null,
        Buffer.from(['OpenPassword.host.1', host.id, time, nonce, fingerprint].join('.')),
        host.key,
      ).toString('base64url')
      proof['openpassword-host'] = [host.id, time, nonce, signature].join('.')
      proof['openpassword-protocol-version'] = '1'
      if (bearer) proof.authorization = bearer
    }
    const r = await api.inject({
      method: q.method,
      url: q.path,
      headers: {
        ...(q.cookie === undefined ? {} : { cookie: q.cookie }),
        ...(q.key === undefined ? {} : { 'idempotency-key': q.key }),
        ...proof,
        ...q.headers,
      },
      ...(q.body === undefined ? {} : { payload: q.body }),
    })
    const body = r.json()
    return {
      status: r.statusCode,
      code: body?.code ?? null,
      replayed: r.headers['openpassword-replayed'] === 'true',
      // A release is named as a version, with the commit appended for an installed release.
      release_named: /^\d+\.\d+\.\d+(\+[0-9a-f]{12})?$/.test(String(r.headers['openpassword-release'])),
      body,
      ...(q.path === '/v1/device/token' && r.statusCode === 200
        ? { authorization: 'Bearer ' + body.access_token }
        : {}),
      ...(body?.status === 'approval_required' && typeof body.execution_id === 'string'
        ? { approval_path: '/admin/approvals/' + body.execution_id }
        : {}),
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
