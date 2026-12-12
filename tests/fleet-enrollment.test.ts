import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'
import { fleetSign } from '../packages/cli/host.ts'

const origin = 'https://vault.example'

async function world(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-')),
    api = service(dir, origin)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const made = authenticator('example-credential', origin)
  let passkey = false,
    cookie = ''
  const send = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => {
    const headers: Record<string, string> = { 'openpassword-protocol-version': '1', ...(cookie ? { cookie } : {}) }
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
      res = await api.inject({ method, url, payload, headers: { ...headers, 'openpassword-approval': String(proof.json().proof) } })
    }
    return res
  }
  const login = await send('POST', '/admin/login', {
    token: readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.token'))!), 'utf8'),
  })
  cookie = String(login.headers['set-cookie']).split(';')[0]
  const vault = (sql: string, ...args: (string | number)[]) => {
    const db = new DatabaseSync(join(dir, 'vault.sqlite'))
    try {
      return /^SELECT/.test(sql) ? db.prepare(sql).all(...args) : (db.prepare(sql).run(...args), [])
    } finally {
      db.close()
    }
  }
  const addPasskey = () => {
    vault('INSERT INTO passkeys VALUES(?,?,?,?,?,?)', made.id, 'owner', 'handle', made.cose as never, 0, 'fixture')
    passkey = true
  }
  const pair = generateKeyPairSync('ed25519')
  const pem = String(pair.privateKey.export({ format: 'pem', type: 'pkcs8' }))
  const pub = String(pair.publicKey.export({ format: 'jwk' }).x)
  const hostKey = () => String(generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x)
  const register = (computers = 2) => send('POST', '/admin/fleet-keys', { label: 'ops', key: pub, computers, days: 30 })
  // Handed in as a computer would, with no session.
  const enroll = (statement: object) =>
    api.inject({ method: 'POST', url: '/v1/hosts/fleet-enroll', payload: statement, headers: { 'openpassword-protocol-version': '1' } })
  const events = () => (vault('SELECT action FROM events') as { action: string }[]).map((e) => e.action)
  return { dir, api, send, vault, addPasskey, pem, pub, hostKey, register, enroll, events }
}

test('a fleet key registered with a passkey connects its number of computers and no more', async (t) => {
  const w = await world(t)
  // A stolen session alone cannot register one.
  assert.equal((await w.register()).statusCode, 403)
  w.addPasskey()
  const registered = await w.register()
  assert.equal(registered.statusCode, 200, registered.body)
  const fleet = registered.json().id as string
  assert.equal((await w.register()).statusCode, 409)
  const statement = (label: string, key = w.hostKey(), pem = w.pem, at = origin) =>
    fleetSign(at, fleet, pem, { label, key }, 10)

  const first = statement('Mac mini')
  const done = await w.enroll(first)
  assert.equal(done.statusCode, 200, done.body)
  // A lost answer: the same statement gives the same computer, and takes no second place.
  assert.equal((await w.enroll(first)).json().id, done.json().id)
  assert.equal((await w.enroll(statement('Gate'))).statusCode, 200)
  const third = await w.enroll(statement('One too many'))
  assert.equal(third.statusCode, 409, third.body)
  const listed = (await w.send('GET', '/admin/fleet-keys')).json()
  assert.deepEqual(listed[0].enrolled.map((h: { label: string }) => h.label), ['Mac mini', 'Gate'])
  assert.equal(w.events().filter((e) => e === 'Computer connected by a fleet key').length, 2)
  assert.ok(w.events().some((e) => e.startsWith('Fleet enrollment refused')))

  // A removed computer's statement does not bring it back.
  assert.equal((await w.send('DELETE', '/admin/hosts/' + done.json().id)).statusCode, 200)
  assert.equal((await w.enroll(first)).statusCode, 409)
})

test('only the registered key, this server, this computer and a short life are accepted', async (t) => {
  const w = await world(t)
  w.addPasskey()
  const fleet = (await w.register(10)).json().id as string
  const request = { label: 'Mac mini', key: w.hostKey() }
  const good = fleetSign(origin, fleet, w.pem, request, 10)
  const other = String(generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }))
  for (const [why, wrong] of [
    ['another private key', fleetSign(origin, fleet, other, request, 10)],
    ['another server', fleetSign('https://elsewhere.example', fleet, w.pem, request, 10)],
    ['another computer key', { ...good, key: w.hostKey() }],
    ['another label', { ...good, label: 'Renamed' }],
    ['a longer life', { ...good, expires: good.expires + 1 }],
    ['an unknown fleet', { ...good, fleet: '00000000-0000-4000-8000-000000000000' }],
  ] as const) {
    const res = await w.enroll(wrong)
    assert.equal(res.statusCode, 403, why + ' ' + res.body)
  }
  assert.throws(() => fleetSign(origin, fleet, w.pem, request, 61), /1 to 60/)
  assert.throws(() => fleetSign(origin, fleet, w.pem, { ...request, label: 'a\nb' }, 10), /not a fleet/)
  // Signed by the right key, but for longer than an hour or already over.
  const { sign } = await import('node:crypto')
  for (const expires of [Date.now() + 2 * 3600000, Date.now() - 1000]) {
    const message = ['OpenPassword.fleet.1', origin, fleet, request.key, String(expires), request.label].join('\n')
    const signature = sign(null, Buffer.from(message), w.pem).toString('base64url')
    assert.equal((await w.enroll({ ...request, fleet, expires, signature })).statusCode, 403)
  }
  assert.equal(w.vault('SELECT * FROM cli_hosts').length, 0)
  assert.equal((await w.enroll(good)).statusCode, 200)
})

test('a revoked or ended fleet key connects nothing, and can take its computers with it', async (t) => {
  const w = await world(t)
  w.addPasskey()
  const fleet = (await w.register(10)).json().id as string
  const statement = () => fleetSign(origin, fleet, w.pem, { label: 'box', key: w.hostKey() }, 10)
  assert.equal((await w.enroll(statement())).statusCode, 200)
  w.vault('UPDATE fleet_keys SET expires=?', Date.now() - 1)
  assert.equal((await w.enroll(statement())).statusCode, 403)
  w.vault('UPDATE fleet_keys SET expires=?', Date.now() + 86400000)
  assert.equal((await w.send('DELETE', '/admin/fleet-keys/' + fleet + '?computers=true')).statusCode, 200)
  assert.equal((await w.enroll(statement())).statusCode, 403)
  assert.equal((w.vault('SELECT revoked FROM cli_hosts')[0] as { revoked: number }).revoked, 1)
})

// The same 32 bytes spelled another way: the last character's two spare bits set.
const respelled = (key: string) => {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const other = key.slice(0, -1) + abc[abc.indexOf(key.slice(-1)) + 1]
  assert.deepEqual(Buffer.from(other, 'base64url'), Buffer.from(key, 'base64url'))
  return other
}

test('a computer key has one spelling, so a removed computer cannot come back under another', async (t) => {
  const w = await world(t)
  w.addPasskey()
  assert.equal(
    (await w.send('POST', '/admin/fleet-keys', { label: 'ops', key: respelled(w.pub), computers: 2, days: 1 })).statusCode,
    422,
  )
  const fleet = (await w.register(10)).json().id as string
  const key = w.hostKey()
  const statement = (k: string) => fleetSign(origin, fleet, w.pem, { label: 'box', key: k }, 10)
  const done = await w.enroll(statement(key))
  assert.equal(done.statusCode, 200, done.body)
  assert.equal((await w.send('DELETE', '/admin/hosts/' + done.json().id)).statusCode, 200)
  assert.equal((await w.enroll(statement(respelled(key)))).statusCode, 422)
  assert.equal((await w.enroll(statement(key))).statusCode, 409)
  // The older ways in refuse it too.
  const ticket = (await w.send('POST', '/admin/hosts', { label: 'ticketed' })).json().ticket as string
  assert.equal((await w.send('POST', '/v1/hosts/enroll', { ticket, key: respelled(w.hostKey()) })).statusCode, 422)
  assert.equal((await w.send('POST', '/v1/hosts/enrollments', { label: 'asked', key: respelled(key) })).statusCode, 422)
  // One stored before this was required is respelled at start.
  w.vault('UPDATE cli_hosts SET pub=? WHERE id=?', respelled(key), done.json().id)
  const again = service(w.dir, origin)
  await again.ready()
  await again.close()
  assert.equal((w.vault('SELECT pub FROM cli_hosts WHERE id=?', done.json().id)[0] as { pub: string }).pub, key)
})

test('a request saved by the previous version is approved under the one spelling of its key', async (t) => {
  const w = await world(t)
  w.addPasskey()
  const ask = async (key: string) => {
    const res = await w.send('POST', '/v1/hosts/enrollments', { label: 'asked', key })
    assert.equal(res.statusCode, 200, res.body)
    return res.json() as { request_id: string; code: string; approve_url: string }
  }
  const approve = (r: Awaited<ReturnType<typeof ask>>) =>
    w.send('POST', '/admin/host-requests/' + r.request_id + '/approve', {
      link: r.approve_url.split('#')[1],
      shown_code: r.code,
    })
  const key = w.hostKey()
  const saved = async () => {
    const request = await ask(key)
    w.vault('UPDATE host_requests SET pub=? WHERE id=?', respelled(key), request.request_id)
    return request
  }
  const first = await saved()
  const second = await saved()
  const done = await approve(first)
  assert.equal(done.statusCode, 200, done.body)
  assert.equal((w.vault('SELECT pub FROM cli_hosts WHERE id=?', done.json().host_id)[0] as { pub: string }).pub, key)
  // The same computer is found again, so it is not connected twice.
  assert.equal((await approve(second)).statusCode, 409)
})

test('signing refuses a flag given twice or with no value', () => {
  const sign = (...extra: string[]) =>
    spawnSync(
      process.execPath,
      ['--import', 'tsx', 'packages/cli/index.ts', 'host', 'fleet', 'sign', '--fleet', 'x', '--key', 'none', '--request',
        'none', ...extra],
      { encoding: 'utf8', env: { ...process.env, OPENPASSWORD_BROKER: origin } },
    ).stderr
  for (const extra of [['--minutes'], ['--fleet', 'y']]) assert.match(sign(...extra), /Usage: openpassword host fleet sign/)
})

test('the installer refuses a path another account could change', { skip: process.platform !== 'darwin' }, (t) => {
  // Not under TMPDIR, which may sit in a folder that others can change: the account's own temporary folder.
  const own = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim()
  const dir = realpathSync(mkdtempSync(join(own, 'trust-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const check = (path: string, kind = 'dir') =>
    spawnSync('bash', ['deploy/macos/install-daemons.sh', '--check-path', kind, path], { encoding: 'utf8' })
  const lib = join(dir, 'lib')
  mkdirSync(lib, { mode: 0o755 })
  const ok = check(join(lib, 'not-there-yet'))
  assert.equal(ok.status, 0, ok.stderr)
  // A folder where a file goes, or a file where a folder goes, would make install write somewhere else.
  assert.match(check(lib, 'file').stderr, /is not a regular file/)
  writeFileSync(join(dir, 'file'), '', { mode: 0o644 })
  assert.equal(check(join(dir, 'file'), 'file').status, 0)
  assert.match(check(join(dir, 'file')).stderr, /is not a folder/)
  assert.match(check(join(dir, 'file', 'below'), 'file').stderr, /is not a folder/)
  symlinkSync(lib, join(dir, 'link'))
  assert.match(check(join(dir, 'link', 'client')).stderr, /is a link/)
  chmodSync(lib, 0o775)
  assert.match(check(lib).stderr, /can be changed by others/)
  chmodSync(lib, 0o755)
  execFileSync('/bin/chmod', ['+a', 'everyone allow add_file,delete_child', lib])
  assert.match(check(join(lib, 'client')).stderr, /access list/)
  assert.match(check('/private/tmp').stderr, /can be changed by others/)
})

test('the daemon installer writes both plists for the named account, and refuses a value XML would read', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daemons-'))
  t.after(async () => rmSync(dir, { recursive: true, force: true }))
  const run = (user: string) =>
    execFileSync(
      'bash',
      ['deploy/macos/install-daemons.sh', '--user', user, '--zeo-root', '/srv/zeo', '--broker', origin, '--node',
        '/opt/node/bin/node', '--client', '/tmp/cli.cjs', '--client-sha256', 'a'.repeat(64), '--print', dir],
      { stdio: 'pipe' },
    )
  run('builder')
  const bridge = readFileSync(join(dir, 'ac.zeo.openpassword.bridge.plist'), 'utf8')
  const keeper = readFileSync(join(dir, 'ac.zeo.openpassword.keeper.plist'), 'utf8')
  for (const plist of [bridge, keeper]) {
    assert.match(plist, /<key>UserName<\/key><string>builder<\/string>/)
    assert.match(plist, /<string>\/usr\/local\/libexec\/openpassword-host\/openpassword-cli.cjs<\/string>/)
    assert.match(plist, /<key>RunAtLoad<\/key><true\/>/)
  }
  assert.match(bridge, /<key>KeepAlive<\/key><true\/>/)
  assert.match(keeper, /<key>StartInterval<\/key><integer>60<\/integer>/)
  assert.throws(() => run('a</string><string>root'), /unexpected character/)
})
