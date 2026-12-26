#!/usr/bin/env node
import { enroll, requestConnection, reconnect, serveHost, proof, fleetRequest, fleetSign, fleetEnroll, hostStatus } from './host.js'
import { sshCommand } from './ssh.js'
import { OpenPassword, type DeviceTokens } from '@openpassword/client'
import { stateDir } from '@openpassword/client/paths'
import { mkdirSync, existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { Writable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'

const [cmd, ...args] = process.argv.slice(2)
const origin = process.env.OPENPASSWORD_BROKER || 'http://127.0.0.1:4141'
// The host bridge's earlier place, `hosts/`, sits inside the CLI's; an enrolled host is not CLI state.
const dir = stateDir('openpassword-cli', join(homedir(), '.config/openpassword'), process.env, ['hosts']),
  file = join(dir, Buffer.from(new URL(origin).origin).toString('base64url') + '.json')
process.umask(0o077)
const agentClient = (token?: string) => new OpenPassword(origin, token, proof)
async function identity<T>(
  fn: (
    previous: DeviceTokens | undefined,
    save: (value: DeviceTokens | null) => void,
  ) => Promise<T>,
  readOnly = false,
) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'devices.sqlite'))
  db.exec(
    'PRAGMA busy_timeout=95000; CREATE TABLE IF NOT EXISTS identities(origin TEXT PRIMARY KEY,tokens TEXT);',
  )
  db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE')
  const profile = process.env.OPENPASSWORD_AGENT?.trim()
  const key = profile ? JSON.stringify([new URL(origin).origin, profile]) : new URL(origin).origin
  try {
    const record = db.prepare('SELECT tokens FROM identities WHERE origin=?').get(key)
    const legacy = !profile && !record && existsSync(file)
    const previous = record
      ? JSON.parse(String(record.tokens))
      : legacy
        ? JSON.parse(readFileSync(file, 'utf8'))
        : undefined
    const save = (value: DeviceTokens | null) => {
      if (value)
        db.prepare('INSERT OR REPLACE INTO identities VALUES(?,?)').run(key, JSON.stringify(value))
      else db.prepare('DELETE FROM identities WHERE origin=?').run(key)
    }
    if (legacy && !readOnly) save(previous)
    const result = await fn(previous, save)
    db.exec('COMMIT')
    if (legacy && !readOnly) unlinkSync(file)
    return result
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw e
  } finally {
    db.close()
  }
}
async function tokens(revoke = false) {
  if (!revoke) {
    const previous = await identity(async (value) => value, true)
    if (previous && Date.parse(previous.access_expires_at) > Date.now() + 30000) return previous
  }
  const unpaired = () =>
    Error(
      'No agent access is paired for this profile: run openpassword pair. This is separate from connecting the ' +
        'computer, which openpassword host status reports.',
    )
  // A refreshed pair is committed on its own: the broker has retired the old one, so nothing later may undo the save.
  const current = await identity(async (previous, save) => {
    if (!previous) throw unpaired()
    if (Date.parse(previous.access_expires_at) > Date.now() + 30000) return previous
    const next = await agentClient().refresh(previous.refresh_token)
    save(next)
    return next
  })
  if (!revoke) return current
  return identity(async (latest, save) => {
    if (!latest) throw unpaired()
    // The lock was let go in between: only the access that was asked about is revoked.
    if (latest.device_id !== current.device_id)
      throw Error('This profile was paired again while revoking, so nothing was revoked. Run openpassword revoke again.')
    await agentClient(latest.access_token).request('/v1/device/revoke', {})
    save(null)
    return latest
  })
}
// Waits for the owner to decide on the bundle line behind this code, then keeps the grant's tokens for this profile.
async function collectGrant(client: OpenPassword) {
  if (process.stdin.isTTY) throw Error('Usage: openpassword bundle collect < line-001.code')
  let code = ''
  for await (const part of process.stdin) {
    if (part.length + code.length > 100) throw Error('Invalid code file')
    code += part.toString('ascii')
  }
  code = code.trim()
  if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw Error('Invalid code file')
  if (await identity(async (existing) => !!existing, true))
    throw Error(
      'Agent profile already paired. Choose a different OPENPASSWORD_AGENT or revoke its agent access first.',
    )
  console.error('Waiting for the owner’s approval')
  // A bundle waits at most a day. The broker says when this one has ended.
  const until = Date.now() + 86400000
  while (Date.now() < until) {
    let wait = 5000
    try {
      const pair = await client.redeem(code)
      await identity(async (previous, save) => {
        if (previous) throw Error('Profile already paired; choose a dedicated OPENPASSWORD_AGENT')
        save(pair)
      })
      console.log('Agent access collected')
      return
    } catch (error) {
      const status = (error as { status?: number }).status
      if (status === 400) throw Error('This request expired or was refused. Nothing was collected.')
      if (status === 429) wait = 10000 + Math.random() * 3000
      else if (!(status === 428 || (status && status >= 500) || error instanceof TypeError))
        throw error
    }
    await new Promise((done) => setTimeout(done, wait))
  }
  throw Error('This request expired. Nothing was collected.')
}
// One variable from an env file, read without running the file. The value is never printed or written anywhere.
function readKey(path: string, variable: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(variable)) throw Error('Invalid variable name')
  const text = readFileSync(path, 'utf8')
  if (text.length > 1048576) throw Error('The env file is too large')
  const found = text
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/))
    .filter((m): m is RegExpMatchArray => !!m && m[1] === variable)
  if (found.length !== 1)
    throw Error(
      found.length
        ? variable + ' is set more than once in that file: keep one line'
        : variable + ' is not set in that file',
    )
  let value = found[0][2].trim()
  const quote = value[0]
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1)
    if (end < 0 || value.slice(1, end).includes('\\'))
      throw Error(variable + ' has a quoted value this reader does not accept: remove the escapes')
    const after = value.slice(end + 1).trim()
    if (after && !after.startsWith('#')) throw Error(variable + ' has text after its closing quote')
    value = value.slice(1, end)
  } else value = value.replace(/\s+#.*$/, '').trim()
  if (!value) throw Error(variable + ' is empty in that file')
  return value
}
// The key alone on stdin, from a pipe and never from a terminal, so it is not echoed or kept in shell history.
async function readPipedKey() {
  if (process.stdin.isTTY) throw Error('Pipe the key on stdin; it is not read from a terminal')
  // Bytes first, decoded once, so a character split between two reads stays whole.
  const parts: Buffer[] = []
  let bytes = 0
  for await (const part of process.stdin) {
    bytes += part.length
    if (bytes > 131074) throw Error('The key on stdin is too long')
    parts.push(Buffer.from(part))
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))
  } catch {
    throw Error('The key on stdin is not valid UTF-8')
  }
  const value = text.replace(/\r?\n$/, '')
  if (value.length > 32768) throw Error('The key on stdin is too long')
  if (!value || /[\r\n]/.test(value)) throw Error('Give exactly one key on one line on stdin')
  return value
}
const keyFingerprint = (secret: string) =>
  createHash('sha256').update(secret).digest('hex').slice(0, 16)
async function main() {
  if (cmd === 'vault-deposit') {
    if (args.length || process.stdin.isTTY) throw Error('Supply only the one-time receipt on stdin')
    let ticket = ''
    for await (const part of process.stdin) {
      if (part.length + ticket.length > 46) throw Error('Invalid deposit receipt')
      ticket += part.toString('ascii')
    }
    ticket = ticket.trim()
    if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw Error('Invalid deposit receipt')
    await new OpenPassword(origin).request('/v1/vault/deposits', { ticket })
    console.log('Private item saved')
    return
  }
  if (cmd === 'harness') {
    const { prepareHarness, targets } = await import('./harness.js')
    if (args.length === 1 && args[0] === 'list') {
      console.log(targets.join('\n'))
      return
    }
    if (
      !(args.length === 3 || (args.length === 4 && args[3] === '--standalone')) ||
      args[0] !== 'prepare'
    )
      throw Error(
        'Usage: openpassword harness list | harness prepare TARGET NEW_DIRECTORY [--standalone]',
      )
    console.log(prepareHarness(args[1], args[2], args[3] === '--standalone'))
    return
  }
  if (cmd === 'version' || cmd === '--version' || cmd === '-V') {
    console.log('OpenPassword CLI 0.5.15 · protocol 1')
    return
  }
  if (cmd === 'setup-code') {
    if (args[0] === '--ssh' && (args.length === 2 || (args.length === 3 && args[2] === '--user'))) {
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/.test(args[1]))
        throw Error('Use an SSH host or SSH config alias.')
      const remote =
        args[2] === '--user'
          ? 'openpassword setup-code'
          : 'sudo -n cat /var/lib/openpassword/operator.token | /opt/openpassword/current/node/bin/node /opt/openpassword/current/public/openpassword-cli.cjs setup-code --operator-stdin'
      const ssh = spawnSync(
        'ssh',
        [
          '-o',
          'ClearAllForwardings=yes',
          '-o',
          'ForwardAgent=no',
          '-o',
          'StrictHostKeyChecking=yes',
          '-T',
          '--',
          args[1],
          remote,
        ],
        { stdio: 'inherit' },
      )
      if (ssh.error || ssh.status !== 0)
        throw Error(
          'Remote setup failed. Verify the SSH host key and operator access. For password-based sudo, use an interactive SSH session.',
        )
      return
    }
    if (
      args.length &&
      !(args.length === 1 && args[0] === '--operator-stdin' && !process.stdin.isTTY)
    )
      throw Error('Usage: openpassword setup-code [--ssh user@host [--user]]')
    // The broker's data directory, found the way the broker finds it (server/main.ts): this must run with the
    // broker's own OPENPASSWORD_HOME or ZEO_ROOT, or it looks in another place.
    let token: string
    if (args.length) token = readFileSync(0, 'utf8').trim()
    else {
      const tokenFile = join(
        process.env.OPENPASSWORD_HOME || stateDir('openpassword', join(homedir(), '.openpassword')),
        'operator.token',
      )
      try {
        token = readFileSync(tokenFile, 'utf8').trim()
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
        throw Error(
          `No broker data at ${tokenFile}: run this as the broker's service owner, with the broker's ` +
            'OPENPASSWORD_HOME or ZEO_ROOT',
        )
      }
    }
    if (!token) throw Error('Host authorization unavailable')
    const port = Number(process.env.OPENPASSWORD_PORT || 4141)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid broker port')
    const code = randomBytes(32).toString('base64url')
    const hash = createHash('sha256').update(code).digest('hex')
    const issued = Date.now()
    const hostKey = createHash('sha256').update(token).digest()
    const proof = createHmac('sha256', hostKey)
      .update('OpenPassword/setup/v1/' + issued + '/' + hash)
      .digest('hex')
    const response = await fetch('http://127.0.0.1:' + port + '/auth/setup-code', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hash, issued, proof }),
    })
    if (!response.ok)
      throw Error(
        'Broker declined setup. Check the installed version and whether an administrator already exists.',
      )
    const result = (await response.json()) as { origin: string }
    console.error(
      'Enter this code at ' + new OpenPassword(result.origin).origin + ' within 10 minutes:',
    )
    console.log(code)
    return
  }
  if (cmd === 'key' && args[0] === 'fingerprint' && args.length === 3) {
    console.log(keyFingerprint(readKey(args[1], args[2])))
    return
  }
  const client = agentClient()
  if (cmd === 'key' && args[0] === 'deposit') {
    const wait = args.at(-1) === '--wait'
    const rest = args.slice(1, wait ? -1 : undefined)
    const piped = rest.length === 4 && rest[3] === '--stdin'
    if (rest.length !== 5 && !piped)
      throw Error(
        'Usage: openpassword key deposit PROVIDER ACCOUNT_NAME ACCOUNT_ID (ENV_FILE VARIABLE | --stdin) [--wait]',
      )
    if (!process.env.OPENPASSWORD_HOST_SOCKET)
      throw Error('Set OPENPASSWORD_HOST_SOCKET to the host signing bridge socket')
    const [provider, label, external_identity, path, variable] = rest
    const secret = piped ? await readPipedKey() : readKey(path, variable),
      print = keyFingerprint(secret)
    const deposit = await client.request<{
      id: string
      state: string
      fingerprint: string
      url: string
      expires_at: string
      connection_id: string | null
    }>('/v1/connections/deposits', { provider, label, external_identity, secret })
    if (deposit.fingerprint !== print) throw Error('The broker reports a different key fingerprint')
    console.log(
      JSON.stringify({
        deposit_id: deposit.id,
        state: deposit.state,
        fingerprint: print,
        url: deposit.url,
        expires_at: deposit.expires_at,
      }),
    )
    if (!wait) return
    console.error('Waiting for the owner to add or refuse it at ' + deposit.url)
    while (Date.parse(deposit.expires_at) > Date.now()) {
      await new Promise((done) => setTimeout(done, 5000))
      const status = await client.request<{ state: string; connection_id: string | null }>(
        '/v1/connections/deposits/' + encodeURIComponent(deposit.id),
      )
      if (status.state !== 'open') {
        console.log(JSON.stringify({ deposit_id: deposit.id, ...status }))
        if (status.state !== 'approved') process.exitCode = 1
        return
      }
    }
    throw Error('The deposit expired. Nothing was added.')
  }
  if (cmd === 'host' && args.length === 1 && args[0] === 'status') {
    const self = await hostStatus(client.origin)
    console.log(JSON.stringify(self))
    console.error('Connected as ' + self.label + ' to ' + client.origin)
    return
  }
  if (cmd === 'host' && args.length === 1 && args[0] === 'reconnect') {
    await reconnect(client.origin, (process.env.OPENPASSWORD_HOST_LABEL || hostname()).slice(0, 100))
    return
  }
  if (cmd === 'host' && args[0] === 'serve' && args.length === 1) {
    if (!process.env.OPENPASSWORD_HOST_SOCKET)
      throw Error('Set OPENPASSWORD_HOST_SOCKET to a Unix socket in a service-owned directory')
    serveHost(client.origin, process.env.OPENPASSWORD_HOST_SOCKET)
    return
  }
  if (cmd === 'host' && args[0] === 'fleet') {
    const [verb, ...rest] = args.slice(1)
    if (verb === 'request' && !rest.length) {
      console.log(JSON.stringify(fleetRequest(client.origin, (process.env.OPENPASSWORD_HOST_LABEL || hostname()).slice(0, 100))))
      return
    }
    if (verb === 'sign' && rest.length >= 4) {
      const flags = new Map<string, string>()
      for (let i = 0; i < rest.length; i += 2) flags.set(rest[i], rest[i + 1])
      const fleet = flags.get('--fleet'),
        keyFile = flags.get('--key'),
        request = flags.get('--request')
      if (
        !fleet ||
        !keyFile ||
        !request ||
        // A flag given twice, or one with no value, is refused rather than guessed at.
        flags.size * 2 !== rest.length ||
        [...flags.keys()].some((f) => !['--fleet', '--key', '--request', '--minutes'].includes(f))
      )
        throw Error('Usage: openpassword host fleet sign --fleet ID --key KEY.pem --request REQUEST.json [--minutes N]')
      const statement = fleetSign(
        client.origin,
        fleet,
        readFileSync(keyFile, 'utf8'),
        JSON.parse(readFileSync(request, 'utf8')),
        Number(flags.get('--minutes') ?? 10),
      )
      console.log(JSON.stringify(statement))
      return
    }
    if (verb === 'enroll' && rest.length === 1) {
      await fleetEnroll(client.origin, JSON.parse(readFileSync(rest[0], 'utf8')))
      return
    }
    throw Error('Usage: openpassword host fleet request | sign --fleet ID --key KEY.pem --request FILE | enroll STATEMENT.json')
  }
  if (cmd === 'host' && args[0] === 'proxy') {
    const { serveProxy, proxyListening, publishProxyKey } = await import('./proxy.js')
    const listening = proxyListening(args.slice(1))
    if (!process.env.OPENPASSWORD_HOST_SOCKET)
      throw Error('Set OPENPASSWORD_HOST_SOCKET to the host signing bridge socket')
    // Refused here, before anything listens, when this profile holds no grant.
    await tokens()
    // One renewal at a time in this process, before the lock shared with other processes is taken.
    let pending: Promise<string> | undefined
    // A new key each run, in a file only this account can read. Whoever is to use the grant is given that file.
    // It is written once this process holds its port: a start that fails touches no running proxy's file.
    const profile = process.env.OPENPASSWORD_AGENT?.trim() ?? ''
    const named = createHash('sha256')
      .update(JSON.stringify([client.origin, profile]))
      .digest('hex')
      .slice(0, 16)
    const key = 'opx_' + randomBytes(32).toString('base64url')
    const publish = (bound: number) =>
      publishProxyKey({ dir, named, listening, key, bound, explicit: process.env.OPENPASSWORD_PROXY_KEY_FILE })
    serveProxy(client.origin, listening, key, publish, () => {
      pending ??= tokens()
        .then((t) => t.access_token)
        .finally(() => {
          pending = undefined
        })
      return pending
    })
    return
  }
  if (cmd === 'bundle') {
    if (args[0] === 'submit' && (args.length === 2 || args.length === 3)) {
      const { submitBundle } = await import('./bundle.js')
      await submitBundle(client, args[1], args[2] ?? args[1] + '.codes')
      return
    }
    if (args[0] === 'collect' && args.length === 1) {
      await collectGrant(client)
      return
    }
    throw Error(
      'Usage: openpassword bundle submit FILE.json [NEW_DIRECTORY] | bundle collect < line-001.code',
    )
  }
  // Given a connected service's reference, ask its owner to let this agent access use it, and wait for the answer.
  if (cmd === 'request') {
    const id = /\bmcp_[0-9a-f-]{8,}/.exec(args.join(' '))?.[0]
    if (!id) throw Error('Usage: openpassword request SERVICE_REFERENCE (copied from the service in the console)')
    let told = false
    for (const until = Date.now() + 86400000; Date.now() < until; ) {
      const asked = await agentClient((await tokens()).access_token).request<{ server: string; state: string }>(
        '/v1/mcp/access-requests',
        { server_id: id },
      )
      if (asked.state === 'allowed') {
        console.log('Allowed: ' + asked.server + '. Restart your harness to see its tools.')
        return
      }
      if (asked.state === 'refused') throw Error('The owner refused access to ' + asked.server)
      if (!told) console.log('Waiting for the owner to answer at ' + client.origin + '/approvals')
      told = true
      await new Promise((done) => setTimeout(done, 5000))
    }
    throw Error('Nobody answered')
  }
  if (cmd === 'mcp') {
    const { serve } = await import('./mcp.js')
    // Serialize refreshes in this process before acquiring the cross-process SQLite lock.
    let pending: Promise<DeviceTokens> | undefined
    await serve(async () => {
      pending ??= tokens().finally(() => {
        pending = undefined
      })
      return agentClient((await pending).access_token)
    })
    return
  }
  if (cmd === 'connect' || (cmd === 'host' && args.length === 1 && args[0] === 'connect')) {
    if (cmd === 'connect' && args.length)
      throw Error('Paste the enrollment token at the prompt or provide it on stdin.')
    if (process.stdin.isTTY)
      process.stderr.write(
        cmd === 'host'
          ? 'Connection code from Settings → Computers (hidden), or press Enter to ask the owner to approve: '
          : 'Agent enrollment token (hidden): ',
      )
    const input = createInterface({
      input: process.stdin,
      terminal: !!process.stdin.isTTY,
      output: new Writable({
        write(_data, _encoding, done) {
          done()
        },
      }),
    })
    let ticket: string
    try {
      const answer = await input[Symbol.asyncIterator]().next()
      ticket = String(answer.value ?? '').trim()
    } finally {
      input.close()
      if (process.stdin.isTTY) process.stderr.write('\n')
    }
    if (!ticket && cmd !== 'host') throw Error('An enrollment token is required.')
    if (cmd === 'host') {
      // No code: ask, and wait for the owner to approve from the printed link.
      if (ticket) await enroll(client.origin, ticket)
      else
        await requestConnection(
          client.origin,
          (process.env.OPENPASSWORD_HOST_LABEL || hostname()).slice(0, 100),
        )
      // The next step, named: without the bridge running, agents on this computer cannot ask for access.
      if (!process.env.OPENPASSWORD_HOST_SOCKET)
        console.error(
          'Next: set OPENPASSWORD_HOST_SOCKET to a socket path and run openpassword host serve; leave it running.',
        )
      return
    }
    await identity(async (previous, save) => {
      if (previous)
        throw Error(
          'Profile already paired. Choose another OPENPASSWORD_AGENT or revoke this profile first.',
        )
      save(await client.redeem(ticket))
    })
    console.log(
      JSON.stringify(await agentClient((await tokens()).access_token).request('/v1/whoami')),
    )
    return
  }
  if (cmd === 'forget') {
    await identity(async (_previous, save) => save(null))
    console.log('Local agent profile removed. Revoke its agent access in the web console.')
    return
  }
  if (cmd === 'pair') {
    if (await identity(async (existing) => !!existing, true))
      throw Error(
        'Agent profile already paired. Choose a different OPENPASSWORD_AGENT or revoke its agent access first.',
      )
    const p = await client.pair(args[0] || process.env.OPENPASSWORD_AGENT || 'CLI')
    if (process.env.OPENPASSWORD_HOST_SOCKET)
      console.log('Approve request ' + p.pairing_id + ' at ' + client.origin + '/approvals:', 'choose Give access for it there')
    else console.log('Open', p.verification_url, 'and approve code', p.user_code)
    while (Date.now() < Date.parse(p.expires_at)) {
      await new Promise((r) => setTimeout(r, p.interval_seconds * 1000))
      try {
        const pair = await client.redeem(p.device_code)
        await identity(async (previous, save) => {
          if (previous) throw Error('Profile already paired; choose a dedicated OPENPASSWORD_AGENT')
          save(pair)
        })
        console.log('Device paired')
        return
      } catch (e) {
        const status = (e as { status?: number }).status
        if (status === 429)
          await new Promise((done) => setTimeout(done, 10000 + Math.random() * 3000))
        else if (status !== 428) throw e
      }
    }
    throw Error('Pairing expired')
  }
  // An agent asking by name (`--secret`), and the files those keys went to. `secret exec --env` is the older form.
  const byName = cmd === 'secret' && (await import('./secret-access.js'))
  if (byName && byName.asksByName(args)) {
    const { secretAccessCommand } = byName
    process.exitCode = await secretAccessCommand(args[0], args.slice(1), {
      origin,
      startKeeper: () =>
        spawn(process.execPath, [...process.execArgv, process.argv[1], 'secret', 'keeper'], {
          detached: true,
          stdio: 'ignore',
        }).unref(),
    })
    return
  }
  if (cmd === 'secret' && args[0] === 'exec') {
    const { secretExec } = await import('./secret-exec.js')
    process.exitCode = await secretExec(args.slice(1), {
      client: async (profile) => {
        // Each key's grant is its own profile: the profile names whose tokens are used for the call.
        process.env.OPENPASSWORD_AGENT = profile
        return agentClient((await tokens()).access_token)
      },
    })
    return
  }
  if (
    ![
      'connections',
      'invoke',
      'artifact',
      'invoke-json',
      'operation',
      'revoke',
      'whoami',
      'activity',
      'watch',
      'capabilities',
      'models',
      'chat',
    ].includes(cmd)
  )
    throw Error(
      'Usage: openpassword vault-deposit < receipt | key deposit PROVIDER ACCOUNT_NAME ACCOUNT_ID (ENV_FILE VARIABLE | --stdin) [--wait] | key fingerprint ENV_FILE VARIABLE | harness list | harness prepare TARGET NEW_DIRECTORY [--standalone] | operation OPERATION_ID REQUEST_KEY | invoke-json | ssh run TARGET DESTINATION [--minutes N] [-- COMMAND] | ssh shell TARGET DESTINATION | ssh targets | host connect | host reconnect | host fleet request|sign|enroll | host serve | host status | host proxy [PORT] [--bind ADDRESS] [--host-name NAME] | secret exec --env NAME=PROFILE -- COMMAND | secret exec|file|drop|keeper|sign|receipt (run openpassword secret for its arguments) | bundle submit FILE.json [NEW_DIRECTORY] | bundle collect < code | setup-code | connect | whoami | activity | watch | capabilities | models | chat MODEL MAX_TOKENS KEY < prompt.txt | pair [name] | request SERVICE_REFERENCE | mcp | connections | invoke CONNECTION OPERATION KEY JSON | artifact ID [SHA256] | revoke',
    )
  if (cmd === 'watch') {
    let cursor: number | undefined = args.length ? Number(args[0]) : undefined
    if (
      args.length > 1 ||
      (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0))
    ) {
      throw Error('Usage: openpassword watch [last-event-id]')
    }
    let delay = 500
    while (true) {
      try {
        const live = agentClient((await tokens()).access_token)
        const page: { events: unknown[]; cursor: number } = await live.request(
          '/v1/activity' + (cursor === undefined ? '' : '?after=' + cursor),
        )
        for (const event of page.events) console.log(JSON.stringify(event))
        cursor = page.cursor
        delay = 500
      } catch (error) {
        const status = (error as { status?: number }).status
        if (!(error instanceof TypeError || status === 429 || (status && status >= 500)))
          throw error
        await new Promise((done) => setTimeout(done, delay + Math.random() * 250))
        delay = Math.min(10000, delay * 2)
      }
    }
  }
  const t = await tokens(cmd === 'revoke')
  if (cmd === 'revoke') return
  const bound = agentClient(t.access_token)
  if (cmd === 'ssh') {
    process.exitCode = await sshCommand(bound, args)
    return
  }
  if (cmd === 'invoke-json' || cmd === 'operation') {
    if (process.stdin.isTTY || (cmd === 'invoke-json' ? args.length !== 0 : args.length !== 2))
      throw Error(
        'Use invoke-json < request.json or operation OPERATION_ID REQUEST_KEY < arguments.json',
      )
    const { z } = await import('zod')
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of process.stdin) {
      bytes += chunk.length
      if (bytes > 65536) throw Error('Invocation exceeds 64 KiB')
      chunks.push(chunk)
    }
    let payload: unknown
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw Error('Invalid invocation JSON')
    }
    const field = z.string().min(1)
    if (cmd === 'operation') {
      const caps = await bound.request<{
        connection_id: string
        connection_revision: string
        external_identity: string
        operations: { id: string }[]
      }>('/v1/capabilities')
      if (!caps.operations.some((op) => op.id === args[0]))
        throw Error('Operation is unavailable to this agent access')
      payload = {
        operation_id: args[0],
        idempotency_key: args[1],
        connection_id: caps.connection_id,
        arguments: payload,
        expect: {
          external_identity: caps.external_identity,
          connection_revision: caps.connection_revision,
        },
      }
    }
    const parsed = z
      .object({
        connection_id: field,
        operation_id: field,
        arguments: z.record(z.string(), z.unknown()),
        idempotency_key: field,
        connector_revision: field.optional(),
        expect: z
          .object({ external_identity: field, connection_revision: field })
          .strict()
          .optional(),
      })
      .strict()
      .safeParse(payload)
    if (!parsed.success) throw Error('Invalid invocation fields')
    const b = parsed.data
    console.log(
      JSON.stringify(
        await bound.invoke(
          b.connection_id,
          b.operation_id,
          b.arguments,
          b.idempotency_key,
          b.expect,
          b.connector_revision,
        ),
      ),
    )
    return
  }
  if (cmd === 'chat') {
    if (args.length !== 3 || process.stdin.isTTY)
      throw Error('Usage: openpassword chat MODEL MAX_TOKENS KEY < prompt.txt')
    console.log(
      JSON.stringify(
        await bound.chat(args[0], readFileSync(0, 'utf8'), Number(args[1]), args[2]),
        null,
        2,
      ),
    )
    return
  }
  if (cmd === 'artifact') {
    if (args.length < 1 || args.length > 2) throw Error('Usage: openpassword artifact ID [SHA256]')
    const want = args[1]?.replace(/^sha256:/, '')
    if (want !== undefined && !/^[0-9a-f]{64}$/.test(want)) throw Error('Invalid SHA-256')
    const bytes = await bound.artifact(args[0])
    if (want !== undefined && createHash('sha256').update(bytes).digest('hex') !== want)
      throw Error('Artifact differs from the expected digest')
    // The exact bytes, nothing added: the digest in the invoke receipt stays checkable.
    process.stdout.write(bytes)
    return
  }
  if (['whoami', 'activity', 'capabilities', 'models'].includes(cmd)) {
    console.log(JSON.stringify(await bound.request('/v1/' + cmd), null, 2))
    return
  }
  const result =
    cmd === 'connections'
      ? await bound.connections()
      : await bound.invoke(args[0], args[1], JSON.parse(args[3] || '{}'), args[2])
  console.log(JSON.stringify(result, null, 2))
}
main().catch((e) => {
  console.error(e.message)
  process.exitCode = typeof e.exitCode === 'number' ? e.exitCode : 1
})
