import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { execFile } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer as httpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'
import { asksByName, envLine, keeper, keyFilePath, secretAccessCommand, sweep, unreachableLimitMs, zeoRoot } from '../packages/cli/secret-access.ts'
import type { SecretAccessDeps } from '../packages/cli/secret-access.ts'

// Synthetic keys only.
const key = 'example-openai-key-0123456789abcdefghij'
const other = 'example-other-key-zyxwvutsrqponmlkji'

function assertNoKey(text: string, where: string) {
  for (const value of [key, other])
    for (const form of [value, Buffer.from(value).toString('base64'), Buffer.from(value).toString('hex')])
      assert.ok(!text.includes(form), where + ' shows a key')
}
test('the check that a text hides the keys does fail when one is shown', () => {
  for (const leak of [key, Buffer.from(other).toString('base64'), Buffer.from(key).toString('hex')])
    assert.throws(() => assertNoKey('x ' + leak, 'a text'), /shows a key/)
})

const freePort = () =>
  new Promise<number>((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number }
      s.close(() => done(port))
    })
  })

async function world(t: { after: (fn: () => Promise<void>) => void }) {
  // Short: a socket path has a small limit.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'oa-')))
  const data = join(base, 'data'),
    root = join(base, 'root')
  mkdirSync(data)
  mkdirSync(root, { mode: 0o755 })
  const port = await freePort(),
    origin = 'http://localhost:' + port
  const api = service(data, origin)
  await api.listen({ host: '127.0.0.1', port })
  const made = authenticator('example-credential', origin)
  let passkey = false
  const answers: string[] = []
  const send = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => {
    const headers: Record<string, string> = cookie ? { cookie } : {}
    let res = await api.inject({ method, url, payload, headers })
    if (res.statusCode === 428 && passkey) {
      const { id, options } = res.json().approval
      const proof = await api.inject({
        method: 'POST',
        url: '/profile/passkeys/approve',
        payload: { id, response: made.assert(options.challenge) },
        headers,
      })
      assert.equal(proof.statusCode, 200, proof.body)
      res = await api.inject({
        method,
        url,
        payload,
        headers: { ...headers, 'openpassword-approval': String(proof.json().proof) },
      })
    }
    answers.push(res.body)
    return res
  }
  let cookie = ''
  const login = await send('POST', '/admin/login', {
    token: readFileSync(join(data, readdirSync(data).find((f) => f.endsWith('.token'))!), 'utf8'),
  })
  cookie = String(login.headers['set-cookie']).split(';')[0]
  const item = async (title: string, value: string) =>
    (await send('POST', '/admin/items', { title, username: 'agent@example.invalid', value })).json().id as string
  const items = { openai: await item('OpenAI key', key), other: await item('Other key', other) }
  const vault = (sql: string, ...args: (string | number)[]) => {
    const db = new DatabaseSync(join(data, 'vault.sqlite'))
    try {
      return /^SELECT/.test(sql) ? db.prepare(sql).all(...args) : (db.prepare(sql).run(...args), [])
    } finally {
      db.close()
    }
  }
  const tenant = String((vault('SELECT tenant FROM items LIMIT 1')[0] as { tenant: string }).tenant)
  const addPasskey = () => {
    vault('INSERT INTO passkeys VALUES(?,?,?,?,?,?)', made.id, 'owner', 'handle', made.cose as never, 0, 'fixture')
    passkey = true
  }
  // An enrolled computer with its own bridge socket, as `openpassword host serve` answers it.
  const computers: { close(): void }[] = []
  async function computer(label: string) {
    const pair = generateKeyPairSync('ed25519')
    const id = 'host-' + randomBytes(4).toString('hex')
    vault(
      'INSERT INTO cli_hosts(id,tenant,label,ticket,expires,pub) VALUES(?,?,?,NULL,?,?)',
      id,
      tenant,
      label,
      Date.now(),
      String(pair.publicKey.export({ format: 'jwk' }).x),
    )
    const signing = createPrivateKey(pair.privateKey.export({ format: 'pem', type: 'pkcs8' }))
    const socket = join(base, 'h' + computers.length)
    const bridge = httpServer((req, res) => {
      const time = String(Date.now()),
        nonce = randomBytes(16).toString('base64url')
      const message = ['OpenPassword.host.1', id, time, nonce, req.url!.slice(1)].join('.')
      res.end([id, time, nonce, sign(null, Buffer.from(message), signing).toString('base64url')].join('.'))
    })
    await new Promise<void>((done) => bridge.listen(socket, done))
    computers.push({ close: () => bridge.close() })
    return { id, socket }
  }
  const first = await computer('Build host')
  const output: string[] = []
  let keepers = 0
  const deps = (extra: Partial<SecretAccessDeps> & { state?: string } = {}): SecretAccessDeps => {
    const state = extra.state ?? 'account'
    process.env.OPENPASSWORD_HOST_SOCKET = first.socket
    return {
      origin,
      env: {
        ZEO_ROOT: root,
        PATH: process.env.PATH,
        ...(state === 'account' ? {} : { OPENPASSWORD_AGENT_HOME: join(base, state) }),
      } as unknown as NodeJS.ProcessEnv,
      pollMs: 20,
      forbiddenRoots: [],
      startKeeper: () => void keepers++,
      say: (line) => void output.push(line),
      ...extra,
    }
  }
  const earlier = process.env.OPENPASSWORD_HOST_SOCKET
  t.after(async () => {
    process.env.OPENPASSWORD_HOST_SOCKET = earlier
    computers.forEach((c) => c.close())
    await api.close()
    rmSync(base, { recursive: true, force: true })
  })
  const run = (verb: string, args: string[], extra?: Parameters<typeof deps>[0]) =>
    secretAccessCommand(verb, args, deps(extra))
  const file = (agent: string, name: string, to: string, wait = 0, variable = 'OPENAI_API_KEY') =>
    run('file', ['--agent', agent, '--secret', variable + '=' + name, '--purpose', 'smoke tests', '--wait', String(wait), '--to', to])
  const list = async () => (await send('GET', '/admin/secret-access')).json()
  const waiting = async () => (await list()).requests.filter((r: { state: string }) => r.state === 'waiting')
  // The owner approves the one waiting request.
  const approve = async (item_id = items.openai, extra: object = {}) => {
    const [request] = await waiting()
    assert.ok(request, 'a request is waiting')
    return send('POST', '/admin/secret-access/' + request.id + '/approve', {
      item_id,
      hours: 1,
      shown_purpose: request.purpose,
      ...extra,
    })
  }
  const events = () => (vault('SELECT action FROM events') as { action: string }[]).map((e) => e.action)
  return {
    base, root, origin, data, api, send, items, vault, addPasskey, computer, first, deps, run, file, list, waiting,
    approve, events, output, answers, keepers: () => keepers,
  }
}
const waitExit = (e: unknown) => (e as { exitCode?: number }).exitCode === 75

test('an agent asks by name, waits for one owner tap with a passkey, and gets a 0600 file that ends with a revoke', async (t) => {
  const w = await world(t)
  const to = 'state/bench/openai.env',
    path = join(w.root, to)
  await assert.rejects(w.file('bench', 'OpenAI key', to), waitExit)
  assert.ok(!existsSync(path), 'nothing is written while it waits')
  assert.equal((await w.waiting()).length, 1)
  assert.equal((await w.send('GET', '/admin/workspace')).json().key_requests[0].agent, 'bench')
  // A stolen session alone cannot approve: a passkey is needed.
  assert.equal((await w.approve()).statusCode, 403)
  w.addPasskey()
  assert.equal((await w.approve()).statusCode, 200)
  // The same command again picks up the same request; no second one appears.
  assert.equal(await w.file('bench', 'OpenAI key', to), 0)
  assert.equal((await w.list()).requests.length, 1)
  assert.equal(readFileSync(path, 'utf8'), 'OPENAI_API_KEY=' + key + '\n')
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(statSync(path).uid, process.getuid!())
  assert.equal(w.keepers(), 1)
  // While it stands, a pass leaves it alone; running the command again replaces its own file.
  await sweep(w.deps())
  assert.ok(existsSync(path))
  assert.equal(await w.file('bench', 'OpenAI key', to), 0)

  const [access] = (await w.list()).requests
  const revoked = await w.send('POST', '/admin/secret-access/' + access.id + '/revoke', {})
  assert.deepEqual(revoked.json(), { state: 'revoked', rule_removed: false, delivered: true })
  await sweep(w.deps())
  assert.ok(!existsSync(path), 'a revoked file is gone')
  assert.ok(w.events().includes('Key file deleted: revoked'))
  // Nothing comes back without a new approval.
  await assert.rejects(w.file('bench', 'OpenAI key', to), waitExit)
  for (const action of ['Key requested', 'Key request approved', 'Key delivered to a file', 'Key access revoked'])
    assert.ok(w.events().includes(action), action)

  const rows = ['events', 'secret_access', 'secret_rules'].map((n) => JSON.stringify(w.vault('SELECT * FROM ' + n)))
  assertNoKey(rows.join('\n'), 'a stored record')
  assertNoKey(w.output.join('\n'), 'CLI output')
  assertNoKey(w.answers.join('\n'), 'an owner view')
})

test('another agent or computer cannot read an agent’s key, even under the same name', async (t) => {
  const w = await world(t)
  w.addPasskey()
  await assert.rejects(w.file('bench', 'OpenAI key', 'bench/a.env'), waitExit)
  assert.equal((await w.approve(undefined, { always: true })).statusCode, 200)
  const [mine] = (await w.list()).requests

  // Same agent name, another account's key: the rule does not match, and it waits.
  await assert.rejects(
    w.run('file', ['--agent', 'bench', '--secret', 'K=OpenAI key', '--purpose', 'p', '--wait', '0', '--to', 'intruder/b.env'], {
      state: 'another-account',
    }),
    waitExit,
  )
  assert.ok(!existsSync(join(w.root, 'intruder/b.env')))
  // Another agent name with the first account's state is another agent too.
  await assert.rejects(w.file('other-agent', 'OpenAI key', 'other/a.env'), waitExit)

  // And the first agent's request is not answered to anyone else, whatever they sign with.
  const stranger = generateKeyPairSync('ed25519')
  const second = await w.computer('Another computer')
  const ask = async (socket: string, path: string, body: object, agentPrivate?: ReturnType<typeof createPrivateKey>) => {
    process.env.OPENPASSWORD_HOST_SOCKET = socket
    const { hostProof } = await import('@openpassword/client/host-proof')
    const text = JSON.stringify(body)
    const headers = await hostProof(w.origin, 'POST', path, '', text)
    if (agentPrivate) {
      const { createHash } = await import('node:crypto')
      const message = ['OpenPassword.agent.1', w.origin, 'POST', path, createHash('sha256').update(text).digest('hex'), headers['OpenPassword-Host']].join('\n')
      headers['OpenPassword-Agent'] = sign(null, Buffer.from(message), agentPrivate).toString('base64url')
    }
    const r = await fetch(w.origin + path, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'openpassword-protocol-version': '1' },
      body: text,
    })
    const answer = await r.text()
    assertNoKey(answer, 'a refusal')
    return r.status
  }
  for (const [path, body] of [
    ['/v1/secrets/requests/' + mine.id + '/issue', { delivery: 'command' }],
    ['/v1/secrets/requests/' + mine.id + '/status', {}],
    ['/v1/secrets/requests/' + mine.id + '/release', { reason: 'dropped' }],
  ] as const) {
    assert.equal(await ask(w.first.socket, path, body, stranger.privateKey), 404, 'another agent key: ' + path)
    assert.equal(await ask(second.socket, path, body, stranger.privateKey), 404, 'another computer: ' + path)
    assert.equal(await ask(w.first.socket, path, body), 404, 'no agent signature: ' + path)
    assert.equal(await ask('', path, body, stranger.privateKey), 403, 'no computer proof: ' + path)
  }
  assert.ok(!w.events().includes('Key file deleted: dropped'))
})

test('a standing rule approves its agent and name by itself, and only those', async (t) => {
  const w = await world(t)
  w.addPasskey()
  await assert.rejects(w.file('bench', 'OpenAI key', 'bench/a.env'), waitExit)
  await w.approve(undefined, { always: true })
  const [approved] = (await w.list()).requests
  // A second name set up by the owner before the agent ever asks for it.
  const added = await w.send('POST', '/admin/secret-rules', {
    access_id: approved.id,
    name: 'spare',
    item_id: w.items.other,
    hours: 2,
  })
  assert.equal(added.statusCode, 200, added.body)
  assert.equal(await w.file('bench', 'spare', 'bench/spare.env'), 0)
  assert.equal(readFileSync(join(w.root, 'bench/spare.env'), 'utf8'), 'OPENAI_API_KEY=' + other + '\n')
  assert.ok(w.events().includes('Key request approved by a standing rule'))
  await assert.rejects(w.file('bench', 'something else', 'bench/c.env'), waitExit)

  // Removing the rule with `revoke` ends what it approved.
  const removed = await w.send('DELETE', '/admin/secret-rules/' + added.json().id + '?revoke=true')
  assert.equal(removed.statusCode, 200, removed.body)
  await sweep(w.deps())
  assert.ok(!existsSync(join(w.root, 'bench/spare.env')))
  await assert.rejects(w.file('bench', 'spare', 'bench/spare.env'), waitExit)

  // Revoking an access takes its own rule with it, so the next ask cannot undo the revoke.
  const revoke = await w.send('POST', '/admin/secret-access/' + approved.id + '/revoke', {})
  assert.equal(revoke.json().rule_removed, true)
  await assert.rejects(w.file('bench', 'OpenAI key', 'bench/a.env'), waitExit)
})

test('a file ends at its time without the broker, and soon after the broker cannot be asked', async (t) => {
  const w = await world(t)
  w.addPasskey()
  await assert.rejects(w.file('bench', 'OpenAI key', 'bench/a.env'), waitExit)
  await w.approve()
  await w.file('bench', 'OpenAI key', 'bench/a.env')
  await assert.rejects(w.file('bench', 'spare', 'bench/b.env'), waitExit)
  await w.approve(w.items.other)
  await w.file('bench', 'spare', 'bench/b.env')
  await w.api.close()
  const a = join(w.root, 'bench/a.env'),
    b = join(w.root, 'bench/b.env')
  const at = Date.now()
  // Nothing was asking for a while (a sleep, a stopped keeper): that is not an outage.
  await sweep({ ...w.deps(), now: () => at + unreachableLimitMs * 2 })
  assert.ok(existsSync(a) && existsSync(b), 'the first unanswered question keeps the files')
  await sweep({ ...w.deps(), now: () => at + unreachableLimitMs * 3 - 5000 })
  assert.ok(existsSync(a) && existsSync(b), 'a short outage keeps the files')
  await sweep({ ...w.deps(), now: () => at + unreachableLimitMs * 3 + 5000 })
  assert.ok(!existsSync(a) && !existsSync(b), 'a long outage removes them: a revoke could not be heard')
})

test('an expired file is gone', async (t) => {
  const w = await world(t)
  w.addPasskey()
  await assert.rejects(w.file('bench', 'OpenAI key', 'bench/a.env'), waitExit)
  await w.approve()
  await w.file('bench', 'OpenAI key', 'bench/a.env')
  await sweep({ ...w.deps(), now: () => Date.now() + 3600000 + 1000 })
  assert.ok(!existsSync(join(w.root, 'bench/a.env')))
  assert.ok(w.events().includes('Key file deleted: expired'))
})

test('a removed computer, a deleted item and `secret drop` each end a file', async (t) => {
  const w = await world(t)
  w.addPasskey()
  const path = join(w.root, 'bench/a.env')
  const deliver = async (item = w.items.openai) => {
    try {
      await w.file('bench', 'OpenAI key', 'bench/a.env')
    } catch (e) {
      if (!waitExit(e)) throw e
      await w.approve(item)
      await w.file('bench', 'OpenAI key', 'bench/a.env')
    }
    assert.ok(existsSync(path))
  }
  await deliver()
  assert.equal(await w.run('drop', ['--agent', 'bench']), 0)
  assert.ok(!existsSync(path))
  assert.ok(w.events().includes('Key file deleted: dropped'))

  await deliver()
  assert.equal((await w.send('DELETE', '/admin/items/' + w.items.openai)).statusCode, 200)
  await sweep(w.deps())
  assert.ok(!existsSync(path), 'deleting the item ends it')

  await deliver(w.items.other)
  w.vault('UPDATE cli_hosts SET revoked=1 WHERE id=?', w.first.id)
  await sweep(w.deps())
  assert.ok(!existsSync(path), 'removing the computer ends it')
})

test('`secret exec --secret` puts the key in the command’s environment and nowhere else', async (t) => {
  const w = await world(t)
  w.addPasskey()
  const seen = join(w.base, 'seen')
  const command = [process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1], process.env.OPENAI_API_KEY)', seen]
  const args = ['--agent', 'bench', '--secret', 'OPENAI_API_KEY=OpenAI key', '--purpose', 'smoke', '--wait', '10', '--', ...command]
  const running = w.run('exec', args)
  for (let i = 0; i < 200 && !(await w.waiting()).length; i++) await new Promise((done) => setTimeout(done, 20))
  await w.approve()
  assert.equal(await running, 0)
  assert.equal(readFileSync(seen, 'utf8'), key)
  const written = readdirSync(w.root, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
  for (const f of written) assertNoKey(readFileSync(join(f.parentPath, f.name), 'latin1'), 'a file under ZEO_ROOT')
  assert.ok(w.events().includes('Key delivered to a command'))
  assertNoKey(w.output.join('\n'), 'CLI output')
})

test('the places a key file may not be', async (t) => {
  const w = await world(t)
  w.addPasskey()
  await assert.rejects(w.file('bench', 'OpenAI key', 'bench/a.env'), waitExit)
  await w.approve()
  const refused = async (to: string, reason: RegExp) => {
    await assert.rejects(w.file('bench', 'OpenAI key', to), reason)
  }
  await refused('../outside.env', /under ZEO_ROOT/)
  await refused(join(w.base, 'outside.env'), /under ZEO_ROOT/)
  mkdirSync(join(w.base, 'elsewhere'))
  symlinkSync(join(w.base, 'elsewhere'), join(w.root, 'link'))
  await refused('link/a.env', /not a plain directory/)
  mkdirSync(join(w.root, 'repo/.git'), { recursive: true })
  await refused('repo/deeper/a.env', /git repository/)
  mkdirSync(join(w.root, 'open'))
  chmodSync(join(w.root, 'open'), 0o777)
  await refused('open/a.env', /not be writable by others/)
  // A file someone else wrote is neither replaced nor later deleted.
  mkdirSync(join(w.root, 'bench'), { recursive: true })
  writeFileSync(join(w.root, 'bench/credentials.env'), 'MINE=1\n', { mode: 0o600 })
  await refused('bench/credentials.env', /left as it is/)
  await w.run('drop', ['--agent', 'bench'])
  assert.equal(readFileSync(join(w.root, 'bench/credentials.env'), 'utf8'), 'MINE=1\n')
  assert.deepEqual(readdirSync(join(w.base, 'elsewhere')), [])
  // A file put in the place of one this tool wrote is left too.
  await w.file('bench', 'OpenAI key', 'bench/a.env')
  writeFileSync(join(w.root, 'bench/new'), 'MINE=2\n', { mode: 0o600 })
  renameSync(join(w.root, 'bench/new'), join(w.root, 'bench/a.env'))
  await w.run('drop', ['--agent', 'bench'])
  assert.equal(readFileSync(join(w.root, 'bench/a.env'), 'utf8'), 'MINE=2\n')

  assert.throws(() => zeoRoot({} as NodeJS.ProcessEnv), /ZEO_ROOT/)
  assert.throws(() => zeoRoot({ ZEO_ROOT: '/' } as unknown as NodeJS.ProcessEnv), /may not be/)
  assert.throws(() => zeoRoot({ ZEO_ROOT: w.root } as unknown as NodeJS.ProcessEnv, [w.base]), /may not be/)
  assert.throws(() => keyFilePath(w.root, 'x/a.env', process.getuid!() + 1), /belong to this account/)
  assert.equal(envLine('A', 'ab/c+d='), 'A=ab/c+d=\n')
  assert.equal(envLine('A', '{"k": "$v"}'), 'A=\'{"k": "$v"}\'\n')
  assert.throws(() => envLine('A', 'two\nlines'), /more than one line/)
  assert.throws(() => envLine('A', "it's"), /quote/)
})

test(
  'the built command writes the file, and its keeper deletes it after a revoke',
  { skip: tmpdir().startsWith('/tmp') && 'ZEO_ROOT may not be under /tmp, which is this host’s temporary directory' },
  async (t) => {
    const w = await world(t)
    w.addPasskey()
    const env = {
      PATH: process.env.PATH,
      HOME: join(w.base, 'built'),
      ZEO_ROOT: w.root,
      OPENPASSWORD_BROKER: w.origin,
      OPENPASSWORD_HOST_SOCKET: w.first.socket,
    }
    mkdirSync(env.HOME)
    const cli = () =>
      promisify(execFile)(
        process.execPath,
        ['packages/cli/dist/index.js', 'secret', 'file', '--agent', 'bench', '--secret', 'K=OpenAI key', '--purpose', 'p', '--wait', '0', '--to', 'built/a.env'],
        { env: env as unknown as NodeJS.ProcessEnv },
      )
    await assert.rejects(cli(), (e: { code: number; stderr: string; stdout: string }) => {
      assertNoKey(e.stderr + e.stdout, 'output')
      return e.code === 75
    })
    await w.approve()
    const { stdout, stderr } = await cli()
    assertNoKey(stdout + stderr, 'output')
    const path = join(w.root, 'built/a.env')
    assert.ok(existsSync(path))
    const [access] = (await w.list()).requests
    await w.send('POST', '/admin/secret-access/' + access.id + '/revoke', {})
    // The keeper started by the command looks every 5 seconds.
    for (let i = 0; i < 150 && existsSync(path); i++) await new Promise((done) => setTimeout(done, 100))
    assert.ok(!existsSync(path), 'the keeper removed it')
    const log = join(w.root, 'state/openpassword-keeper-' + process.getuid!(), 'keeper.log')
    if (existsSync(log)) assertNoKey(readFileSync(log, 'utf8'), 'the keeper log')
  },
)

test('a paused workspace sends no key, and an unanswered request lapses and frees its place', async (t) => {
  const w = await world(t)
  w.addPasskey()
  await assert.rejects(w.file('bench', 'OpenAI key', 'bench/a.env'), waitExit)
  await w.approve()
  assert.equal((await w.send('POST', '/admin/dispatch', { paused: true })).statusCode, 200)
  await assert.rejects(w.file('bench', 'OpenAI key', 'bench/a.env'), /423/)
  assert.ok(!existsSync(join(w.root, 'bench/a.env')))
  await w.send('POST', '/admin/dispatch', { paused: false })
  assert.equal(await w.file('bench', 'OpenAI key', 'bench/a.env'), 0)

  for (let i = 0; i < 20; i++) await assert.rejects(w.file('bench', 'spare ' + i, 'bench/b.env'), waitExit)
  await assert.rejects(w.file('bench', 'one more', 'bench/b.env'), /429/)
  const [old] = await w.waiting()
  w.vault("UPDATE secret_access SET created=created-86400000 WHERE state='waiting'")
  assert.deepEqual(await w.waiting(), [])
  const late = await w.send('POST', '/admin/secret-access/' + old.id + '/approve', {
    item_id: w.items.openai,
    hours: 1,
    shown_purpose: old.purpose,
  })
  assert.equal(late.statusCode, 409)
  await assert.rejects(w.file('bench', 'one more', 'bench/b.env'), waitExit)
})

test('an argument of the command being run does not change which `secret exec` this is', () => {
  assert.equal(asksByName(['exec', '--env', 'A=profile', '--', 'tool', '--secret', 'x']), false)
  assert.equal(asksByName(['exec', '--agent', 'a', '--secret', 'A=name', '--', 'tool']), true)
  assert.equal(asksByName(['exec', '--env', 'A=profile']), false)
  assert.equal(asksByName(['file', '--secret', 'A=name']), true)
})

test('a write stopped or failed part way leaves nothing untracked', async (t) => {
  const w = await world(t)
  w.addPasskey()
  const path = join(w.root, 'bench/a.env')
  const files = () => readdirSync(join(w.root, 'bench')).sort()
  await assert.rejects(w.file('bench', 'OpenAI key', 'bench/a.env'), waitExit)
  await w.approve()

  // The process is killed with the key staged and not yet in place.
  const script = join(w.base, 'killed.mts')
  const module = join(process.cwd(), 'packages/cli/secret-access.ts')
  writeFileSync(
    script,
    "import { secretAccessCommand } from " + JSON.stringify(module) + "\n" +
      "await secretAccessCommand('file', ['--agent','bench','--secret','OPENAI_API_KEY=OpenAI key','--purpose','p','--wait','0','--to','bench/a.env']," +
      "{ origin: process.argv[2], env: process.env, forbiddenRoots: [], say: () => {}, beforePublish: () => process.kill(process.pid, 'SIGKILL') })\n",
  )
  await assert.rejects(
    promisify(execFile)(process.execPath, ['--import', 'tsx', script, w.origin], {
      env: { ...w.deps().env, OPENPASSWORD_HOST_SOCKET: w.first.socket } as NodeJS.ProcessEnv,
    }),
    (e: { signal: string }) => e.signal === 'SIGKILL',
  )
  assert.equal(files().length, 1)
  assert.match(files()[0], /^a\.env\..*\.part$/)
  await sweep({ ...w.deps(), now: () => Date.now() + 61000 })
  assert.deepEqual(files(), [], 'the staged key is removed')

  // A replacement that fails keeps the earlier file, still tracked, so a revoke removes it.
  assert.equal(await w.file('bench', 'OpenAI key', 'bench/a.env'), 0)
  await assert.rejects(
    w.run('file', ['--agent', 'bench', '--secret', 'OPENAI_API_KEY=OpenAI key', '--purpose', 'p', '--wait', '0', '--to', 'bench/a.env'], {
      beforePublish: () => {
        throw Error('stopped before the replacement')
      },
    }),
    /stopped before/,
  )
  assert.deepEqual(files(), ['a.env'])
  const access = (await w.list()).requests.find((r: { state: string }) => r.state === 'approved')
  await w.send('POST', '/admin/secret-access/' + access.id + '/revoke', {})
  await sweep(w.deps())
  assert.ok(!existsSync(path), 'the earlier file was still tracked')
})

test('a broker that does not answer delays no deadline', async (t) => {
  const w = await world(t)
  w.addPasskey()
  await assert.rejects(w.file('bench', 'OpenAI key', 'bench/a.env'), waitExit)
  await w.approve()
  await w.file('bench', 'OpenAI key', 'bench/a.env')
  await w.api.close()
  // The same address, taking calls and never answering them.
  let asked = 0
  const held: { destroy(): void }[] = []
  const silent = httpServer((req) => {
    asked++
    held.push(req.socket)
  })
  await new Promise<void>((done) => silent.listen(Number(new URL(w.origin).port), '127.0.0.1', done))
  let clock = Date.now()
  const watching = keeper({ ...w.deps(), now: () => clock }, 0)
  for (let i = 0; i < 200 && !asked; i++) await new Promise((done) => setTimeout(done, 20))
  assert.ok(asked, 'the keeper is waiting on the broker')
  clock += 3600000 + 1000
  const path = join(w.root, 'bench/a.env')
  for (let i = 0; i < 100 && existsSync(path); i++) await new Promise((done) => setTimeout(done, 20))
  assert.ok(!existsSync(path), 'removed while the call still hangs')
  held.forEach((s) => s.destroy())
  silent.closeAllConnections()
  silent.close()
  // The deletion cannot be reported; after a day the keeper stops trying and ends.
  clock += 86400000
  await watching
})

test('a first write that is killed is cleared up by the keeper already running, with no further command', async (t) => {
  const w = await world(t)
  w.addPasskey()
  await assert.rejects(w.file('bench', 'OpenAI key', 'bench/a.env'), waitExit)
  await w.approve()
  const module = JSON.stringify(join(process.cwd(), 'packages/cli/secret-access.ts'))
  const watcher = join(w.base, 'watcher.mts'),
    writer = join(w.base, 'writer.mts')
  writeFileSync(
    watcher,
    'import { keeper } from ' + module + '\n' +
      'await keeper({ origin: process.argv[2], env: process.env, pollMs: 100, stagingLimitMs: 500 }, 0)\n',
  )
  const tsx = import.meta.resolve('tsx')
  writeFileSync(
    writer,
    "import { spawn } from 'node:child_process'\nimport { secretAccessCommand } from " + module + '\n' +
      "await secretAccessCommand('file', ['--agent','bench','--secret','OPENAI_API_KEY=OpenAI key','--purpose','p','--wait','0','--to','bench/a.env']," +
      '{ origin: process.argv[2], env: process.env, forbiddenRoots: [], say: () => {}, ' +
      'startKeeper: () => spawn(process.execPath, ["--import", ' + JSON.stringify(tsx) + ', ' + JSON.stringify(watcher) + ", process.argv[2]], { detached: true, stdio: 'ignore' }).unref(), " +
      "beforePublish: () => process.kill(process.pid, 'SIGKILL') })\n",
  )
  await assert.rejects(
    promisify(execFile)(process.execPath, ['--import', tsx, writer, w.origin], {
      env: { ...w.deps().env, OPENPASSWORD_HOST_SOCKET: w.first.socket } as NodeJS.ProcessEnv,
    }),
    (e: { signal: string }) => e.signal === 'SIGKILL',
  )
  const left = () => readdirSync(join(w.root, 'bench'))
  for (let i = 0; i < 200 && left().length; i++) await new Promise((done) => setTimeout(done, 100))
  assert.deepEqual(left(), [])
})

test('a file whose agent key is gone is removed after the unconfirmed limit', async (t) => {
  const w = await world(t)
  w.addPasskey()
  await assert.rejects(w.file('bench', 'OpenAI key', 'bench/a.env'), waitExit)
  await w.approve()
  await w.file('bench', 'OpenAI key', 'bench/a.env')
  const keys_ = join(w.root, 'state/openpassword-agents-' + process.getuid!())
  rmSync(keys_, { recursive: true })
  const at = Date.now(),
    path = join(w.root, 'bench/a.env')
  await sweep({ ...w.deps(), now: () => at })
  assert.ok(existsSync(path))
  await sweep({ ...w.deps(), now: () => at + unreachableLimitMs + 1000 })
  assert.ok(!existsSync(path))
  assert.ok(!existsSync(keys_), 'the keeper makes no new key')
})

test('a release signing key asks every time, for one computer and agent key, once, and says who approved', async (t) => {
  const w = await world(t)
  const signer = (purpose: string, extra: string[] = [], options?: Parameters<typeof w.deps>[0]) =>
    w.run(
      'exec',
      ['--agent', 'signer', '--secret', 'SIGNING_KEY=release key', '--purpose', purpose, '--wait', '0', ...extra,
        '--', process.execPath, '-e', 'process.exit(process.env.SIGNING_KEY ? 0 : 3)'],
      { state: 'signer-home', ...options },
    )
  w.addPasskey()
  // Before the rules: a standing rule and a live access exist.
  await assert.rejects(signer('first build'), waitExit)
  assert.equal((await w.approve(undefined, { always: true })).statusCode, 200)
  const [first] = (await w.list()).requests
  const url = '/admin/secret-items/' + w.items.openai + '/rules'
  const set = await w.send('PUT', url, { access_id: first.id })
  assert.equal(set.statusCode, 200, set.body)
  // Setting them ends what was granted under the old terms.
  let listing = await w.list()
  assert.equal(listing.rules.length, 0)
  assert.equal(listing.requests[0].state, 'revoked')
  assert.equal(listing.items.find((i: { id: string }) => i.id === w.items.openai).release_rules.agent, 'signer')

  // No standing rule, by either way of making one.
  await assert.rejects(signer('build 1'), waitExit)
  assert.equal((await w.approve(undefined, { always: true })).statusCode, 409)
  const rule = await w.send('POST', '/admin/secret-rules', {
    access_id: first.id,
    name: 'release key',
    item_id: w.items.openai,
    hours: 1,
  })
  assert.equal(rule.statusCode, 409, rule.body)
  assert.equal((await w.approve()).statusCode, 200)
  const [approved] = (await w.list()).requests
  const lasts = Date.parse(approved.expires_at) - Date.now()
  assert.ok(lasts > 9 * 60000 && lasts <= 10 * 60000, 'ten minutes: ' + lasts)
  // It is never written to a file, and the refusal does not spend the approval.
  await assert.rejects(
    w.run('file', ['--agent', 'signer', '--secret', 'K=release key', '--purpose', 'build 1', '--wait', '0', '--to', 's/k.env'], { state: 'signer-home' }),
    /never written to a file/,
  )
  assert.ok(!existsSync(join(w.root, 's/k.env')))
  assert.equal(await signer('build 1'), 0)
  // No file was delivered, so a report that one was deleted records nothing.
  const released = () => w.events().filter((e) => e.startsWith('Key file deleted')).length
  const before = released()
  const agents = join(w.base, 'signer-home')
  const pem = readdirSync(agents, { recursive: true, encoding: 'utf8' }).find((f) => f.endsWith('-signer.pem'))!
  const path = '/v1/secrets/requests/' + approved.id + '/release',
    body = JSON.stringify({ reason: 'dropped' })
  process.env.OPENPASSWORD_HOST_SOCKET = w.first.socket
  const { hostProof } = await import('@openpassword/client/host-proof')
  const headers = await hostProof(w.origin, 'POST', path, '', body)
  const message = ['OpenPassword.agent.1', w.origin, 'POST', path, createHash('sha256').update(body).digest('hex'), headers['OpenPassword-Host']].join('\n')
  headers['OpenPassword-Agent'] = sign(null, Buffer.from(message), createPrivateKey(readFileSync(join(agents, pem)))).toString('base64url')
  const report = await fetch(w.origin + path, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', 'openpassword-protocol-version': '1' },
    body,
  })
  assert.equal(report.status, 200)
  assert.equal(released(), before)
  assert.equal((await w.list()).requests[0].released, null)
  assert.ok(w.output.some((l) => l.includes('approved by owner, request ' + approved.id)), w.output.join('\n'))
  // One approval, one use: the same command again waits for another tap.
  await assert.rejects(signer('build 1'), waitExit)
  assert.equal((await w.list()).requests.length, 3)

  // Another purpose is another request, even after approval.
  assert.equal((await w.approve()).statusCode, 200)
  const [unused] = (await w.list()).requests
  await assert.rejects(signer('build 2'), waitExit)
  listing = await w.list()
  assert.equal(listing.requests.find((r: { id: string }) => r.id === unused.id).state, 'revoked')
  assert.equal((await w.waiting())[0].purpose, 'build 2')
  await w.send('POST', '/admin/secret-access/' + listing.requests[0].id + '/deny', {})

  // Another agent key, though it asks under the same names, cannot be approved.
  await assert.rejects(signer('build 3', [], { state: 'another-account' }), waitExit)
  const refused = await w.approve()
  assert.equal(refused.statusCode, 409, refused.body)
  assert.match(refused.body, /bound to another/)

  // An agent access cannot use it.
  const connection = await w.send('POST', '/admin/connections', {
    provider: 'stored_secret',
    label: 'bypass',
    external_identity: 'bypass',
    ownership: 'organization',
    vault_item_id: w.items.openai,
  })
  assert.equal(connection.statusCode, 409, connection.body)
  assert.match(connection.body, /release signing key/)

  // Removing the rules returns the item to ordinary terms, and needs a passkey.
  assert.equal((await w.send('DELETE', url)).statusCode, 200)
  assert.equal((await w.approve(undefined, { always: true })).statusCode, 200)
  for (const action of ['Release signing rules set', 'Release signing rules removed', 'Key access replaced by a new request'])
    assert.ok(w.events().includes(action), action)
  assertNoKey(w.output.join('\n'), 'CLI output')
  assertNoKey(w.answers.join('\n'), 'an owner view')
})

test('two fetches of one signing approval cannot both have the key, and the rules need a passkey', async (t) => {
  const w = await world(t)
  await assert.rejects(w.file('signer', 'release key', 's/a.env'), waitExit)
  const [asked] = (await w.list()).requests
  const url = '/admin/secret-items/' + w.items.openai + '/rules'
  assert.equal((await w.send('PUT', url, { access_id: asked.id })).statusCode, 403)
  w.addPasskey()
  assert.equal((await w.send('PUT', url, { access_id: asked.id })).statusCode, 200)
  assert.equal((await w.approve()).statusCode, 200)
  const exec = () =>
    w.run('exec', ['--agent', 'signer', '--secret', 'K=release key', '--purpose', 'smoke tests', '--wait', '0', '--',
      process.execPath, '-e', ''])
  const results = await Promise.allSettled([exec(), exec()])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, JSON.stringify(results))
  assert.equal(w.events().filter((e) => e === 'Key delivered to a command').length, 1)
  // The item's rules go with the item.
  assert.equal((await w.send('DELETE', '/admin/items/' + w.items.openai)).statusCode, 200)
  assert.equal(w.vault('SELECT * FROM item_release_rules').length, 0)
})

test('a workspace editor can neither reveal nor delete a release signing key', async (t) => {
  const w = await world(t)
  w.addPasskey()
  await assert.rejects(w.file('signer', 'release key', 's/a.env'), waitExit)
  const [asked] = (await w.list()).requests
  const made = (await w.send('POST', '/admin/members', { label: 'Example editor', role: 'editor' })).json()
  const login = await w.api.inject({ method: 'POST', url: '/admin/login', payload: { token: made.token } })
  const headers = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const reveal = () => w.api.inject({ method: 'POST', url: '/admin/items/' + w.items.openai + '/reveal', headers })
  const remove = () => w.api.inject({ method: 'DELETE', url: '/admin/items/' + w.items.openai, headers })
  assert.equal((await reveal()).statusCode, 200, 'an ordinary item is theirs to reveal')
  assert.equal((await w.send('PUT', '/admin/secret-items/' + w.items.openai + '/rules', { access_id: asked.id })).statusCode, 200)
  assert.equal((await reveal()).statusCode, 403)
  assert.equal((await remove()).statusCode, 403)
})

// A synthetic release signer: a fresh key and made-up Apple material.
function releaseValue(change: (v: Record<string, any>) => void = () => {}) {
  const pair = generateKeyPairSync('ed25519')
  const pem = String(pair.privateKey.export({ format: 'pem', type: 'pkcs8' }))
  const seed = Buffer.from(String(pair.privateKey.export({ format: 'jwk' }).d), 'base64url')
  const body = pem.replace(/-----[^-]+-----|\s/g, '')
  const value: Record<string, any> = {
    schema: 'openpassword.release-signing/1',
    ed25519_key: pem,
    deliver: {
      apple_p12: Buffer.from('synthetic certificate').toString('base64'),
      apple_p12_password: 'synthetic-password',
      notary_key: 'synthetic-notary-key',
      notary_key_id: 'SYNTHETIC1',
      notary_issuer: 'synthetic-issuer',
    },
  }
  change(value)
  const forms = [body, seed.toString('base64').replace(/=+$/, ''), seed.toString('base64url'), seed.toString('hex')]
  const assertNoSigningKey = (text: string, where: string) => {
    for (const form of forms) assert.ok(!text.includes(form), where + ' shows the signing key')
  }
  return { text: JSON.stringify(value), pem, seed, body, publicKey: pair.publicKey, assertNoSigningKey }
}

async function signerWorld(t: Parameters<typeof world>[0]) {
  const w = await world(t)
  w.addPasskey()
  const release = releaseValue()
  const item = (
    await w.send('POST', '/admin/items', { title: 'Release signer', username: '', value: release.text })
  ).json().id as string
  const client = join(w.base, 'client.cjs')
  writeFileSync(client, 'console.log("synthetic client")\n')
  const sha256 = createHash('sha256').update(readFileSync(client)).digest('hex')
  const state = { state: 'signer-home' }
  const sign_ = (signature: string, command: string[] = [], purpose = 'build 1') =>
    w.run(
      'sign',
      ['--agent', 'release', '--secret', 'release signer', '--purpose', purpose, '--wait', '0', '--in', client,
        '--signature', join(w.base, signature), ...(command.length ? ['--', ...command] : [])],
      state,
    )
  // A request signed as the signer itself, for what no command sends.
  const post = async (path: string, body: object) => {
    const agents = join(w.base, 'signer-home')
    const pem = readdirSync(agents, { recursive: true, encoding: 'utf8' }).find((f) => f.endsWith('-release.pem'))!
    const text = JSON.stringify(body)
    process.env.OPENPASSWORD_HOST_SOCKET = w.first.socket
    const { hostProof } = await import('@openpassword/client/host-proof')
    const headers = await hostProof(w.origin, 'POST', path, '', text)
    const message = ['OpenPassword.agent.1', w.origin, 'POST', path, createHash('sha256').update(text).digest('hex'), headers['OpenPassword-Host']].join('\n')
    headers['OpenPassword-Agent'] = sign(null, Buffer.from(message), createPrivateKey(readFileSync(join(agents, pem)))).toString('base64url')
    const r = await fetch(w.origin + path, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'openpassword-protocol-version': '1' },
      body: text,
    })
    return { status: r.status, body: await r.text() }
  }
  const setSigner = async () => {
    const [asked] = (await w.list()).requests
    return w.send('PUT', '/admin/secret-items/' + item + '/rules', { access_id: asked.id, signer: true })
  }
  return { ...w, release, item, client, sha256, sign: sign_, post, setSigner }
}

test('a release signer signs the approved file and never sends its key', async (t) => {
  const w = await signerWorld(t)
  const seen: string[] = []
  const real = globalThis.fetch
  globalThis.fetch = async (...args) => {
    const r = await real(...args)
    seen.push(await r.clone().text())
    return r
  }
  t.after(async () => void (globalThis.fetch = real))
  await assert.rejects(w.sign('a.sig'), waitExit)
  assert.equal((await w.setSigner()).statusCode, 200)
  assert.equal((await w.list()).items.find((i: { id: string }) => i.id === w.item).release_rules.signer, true)
  assert.match((await w.waiting())[0].purpose, new RegExp('^build 1 sha256:' + w.sha256 + '$'))
  assert.equal((await w.approve(w.item)).statusCode, 200)

  const out = join(w.base, 'env.json')
  const dump = [process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.env))', out]
  assert.equal(await w.sign('a.sig', dump), 0)
  const signature = readFileSync(join(w.base, 'a.sig'))
  assert.ok(verify(null, readFileSync(w.client), w.release.publicKey, signature), 'the signature verifies')
  const env = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(env.APPLE_P12_PASSWORD, 'synthetic-password')
  assert.equal(env.NOTARY_KEY_ID, 'SYNTHETIC1')
  assert.ok(w.events().includes('Release signed, sha256:' + w.sha256))
  assert.ok(w.output.some((l) => l.startsWith('Signed; approved by owner, request ')))
  w.release.assertNoSigningKey(readFileSync(out, 'utf8'), 'the command’s environment')

  // One approval, one signature, and no second file is left behind.
  await assert.rejects(w.sign('b.sig'), waitExit)
  assert.ok(!existsSync(join(w.base, 'b.sig')))
  const [used] = (await w.list()).requests.filter((r: { delivered_at: string | null }) => r.delivered_at)
  const content = readFileSync(w.client).toString('base64')
  assert.equal((await w.post('/v1/secrets/requests/' + used.id + '/sign', { content })).status, 409)

  // Nor is it sent to anyone who asks for it as an ordinary key.
  assert.equal((await w.approve(w.item)).statusCode, 200)
  const [access] = (await w.list()).requests
  const issued = await w.post('/v1/secrets/requests/' + access.id + '/issue', { delivery: 'command' })
  assert.equal(issued.status, 409)
  assert.match(issued.body, /never sent/)

  // The digest is checked here: an approved purpose that does not name the file signs nothing.
  const other = Buffer.from('another file').toString('base64')
  const wrong = await w.post('/v1/secrets/requests/' + access.id + '/sign', { content: other })
  assert.equal(wrong.status, 409)
  assert.match(wrong.body, /does not name the SHA-256/)
  // The refusals spent nothing.
  assert.equal(await w.sign('c.sig'), 0)

  w.release.assertNoSigningKey(seen.join('\n'), 'an answer to the signer')
  w.release.assertNoSigningKey(w.answers.join('\n'), 'an owner view')
  w.release.assertNoSigningKey(w.output.join('\n'), 'CLI output')
  w.release.assertNoSigningKey(JSON.stringify(w.vault('SELECT * FROM events')), 'an event')
})

test('two signatures cannot come from one approval', async (t) => {
  const w = await signerWorld(t)
  await assert.rejects(w.sign('a.sig'), waitExit)
  assert.equal((await w.setSigner()).statusCode, 200)
  assert.equal((await w.approve(w.item)).statusCode, 200)
  const results = await Promise.allSettled([w.sign('b.sig'), w.sign('c.sig')])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, JSON.stringify(results))
  assert.equal([existsSync(join(w.base, 'b.sig')), existsSync(join(w.base, 'c.sig'))].filter(Boolean).length, 1)
  assert.equal(w.events().filter((e) => e.startsWith('Release signed')).length, 1)
})

test('a signing value in the wrong layout cannot be made a release signer, and is never sent or linked', async (t) => {
  const w = await signerWorld(t)
  await assert.rejects(w.sign('a.sig'), waitExit)
  const [asked] = (await w.list()).requests
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' })
  const copy = releaseValue()
  const withKey = (put: (v: Record<string, any>) => void) => {
    const value = JSON.parse(copy.text)
    put(value)
    return JSON.stringify(value)
  }
  const wrong = [
    'not JSON',
    withKey((v) => (v.extra = 'member')),
    withKey((v) => delete v.deliver.notary_key),
    withKey((v) => (v.deliver.extra = 'member')),
    withKey((v) => (v.ed25519_key = 'not a key')),
    withKey((v) => (v.ed25519_key = String(rsa))),
    withKey((v) => (v.deliver.notary_key = copy.pem)),
    withKey((v) => (v.deliver.notary_issuer = copy.seed.toString('hex'))),
    withKey((v) => (v.deliver.notary_key_id = copy.seed.toString('base64url'))),
    withKey((v) => (v.deliver.apple_p12 = Buffer.concat([Buffer.from('x'), copy.seed]).toString('base64'))),
  ]
  for (const [n, value] of wrong.entries()) {
    const id = (await w.send('POST', '/admin/items', { title: 'wrong ' + n, username: '', value })).json().id
    const set = await w.send('PUT', '/admin/secret-items/' + id + '/rules', { access_id: asked.id, signer: true })
    assert.equal(set.statusCode, 422, n + ' ' + set.body)
    copy.assertNoSigningKey(set.body, 'a refusal')
  }
  // Before any rules are set on it: no computer receives it whole, no connection uses it, no editor reads it.
  assert.equal((await w.approve(w.item, { always: true })).statusCode, 200)
  const issued = await w.post('/v1/secrets/requests/' + asked.id + '/issue', { delivery: 'command' })
  assert.equal(issued.status, 409)
  w.release.assertNoSigningKey(issued.body, 'a refusal')
  const signed = await w.post('/v1/secrets/requests/' + asked.id + '/sign', {
    content: readFileSync(w.client).toString('base64'),
  })
  assert.equal(signed.status, 409)
  assert.match(signed.body, /not a release signer/)
  const connection = await w.send('POST', '/admin/connections', {
    provider: 'stored_secret',
    label: 'bypass',
    external_identity: 'bypass',
    ownership: 'organization',
    vault_item_id: w.item,
  })
  assert.equal(connection.statusCode, 409, connection.body)
  const made = (await w.send('POST', '/admin/members', { label: 'Example editor', role: 'editor' })).json()
  const login = await w.api.inject({ method: 'POST', url: '/admin/login', payload: { token: made.token } })
  const reveal = await w.api.inject({
    method: 'POST',
    url: '/admin/items/' + w.item + '/reveal',
    headers: { cookie: String(login.headers['set-cookie']).split(';')[0] },
  })
  assert.equal(reveal.statusCode, 403)
})

test('an item under signing rules signs nothing unless the owner made it a release signer', async (t) => {
  const w = await signerWorld(t)
  await assert.rejects(w.sign('a.sig'), waitExit)
  const [asked] = (await w.list()).requests
  const set = await w.send('PUT', '/admin/secret-items/' + w.item + '/rules', { access_id: asked.id })
  assert.equal(set.statusCode, 200, set.body)
  assert.equal(set.json().signer, false)
  assert.equal((await w.approve(w.item)).statusCode, 200)
  await assert.rejects(w.sign('a.sig'), /not a release signer/)
  assert.ok(!existsSync(join(w.base, 'a.sig')), 'no empty signature is left')
  assert.ok(!w.events().some((e) => e.startsWith('Release signed')))
})
