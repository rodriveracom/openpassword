// The built CLI asks for a bundle through the Unix signing socket and collects a grant once the owner has approved.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { service } from '../server/service.ts'

test('built CLI submits a bundle, prints the link and collects a line', { timeout: 40000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-bundle-cli-')),
    socket = join(dir, 'host.sock')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const probe = createServer()
  const listen = once(probe, 'listening')
  probe.listen(socket)
  try {
    await listen
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('Unix sockets denied by the execution environment')
      return
    }
    throw e
  }
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  const portProbe = createServer()
  portProbe.listen(0, '127.0.0.1')
  await once(portProbe, 'listening')
  const port = (portProbe.address() as { port: number }).port
  await new Promise<void>((resolve) => portProbe.close(() => resolve()))
  const origin = 'http://127.0.0.1:' + port,
    api = service(dir, origin)
  await api.listen({ port, host: '127.0.0.1' })
  t.after(() => api.close())
  const env = {
    ...process.env,
    HOME: dir,
    OPENPASSWORD_BROKER: origin,
    OPENPASSWORD_HOST_SOCKET: socket,
    OPENPASSWORD_AGENT: 'writer',
  }
  const cli = (...args: string[]) =>
    spawn(process.execPath, ['packages/cli/dist/index.js', ...args], { env })
  async function run(args: string[], input = '') {
    const child = cli(...args)
    let out = '',
      error = ''
    child.stdout.on('data', (part) => (out += part))
    child.stderr.on('data', (part) => (error += part))
    const done = once(child, 'close')
    child.stdin.end(input)
    return { code: (await done)[0] as number, out, error }
  }
  const post = (url: string, payload: object, cookie = '') =>
    api.inject({ method: 'POST', url, payload, headers: { cookie } })
  const cookie = String(
    (await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') }))
      .headers['set-cookie'],
  ).split(';')[0]
  const { ticket } = (await post('/admin/hosts', { label: 'example runner' }, cookie)).json()
  assert.equal((await run(['host', 'connect'], ticket + '\n')).code, 0)
  const bridge = cli('host', 'serve')
  t.after(() => {
    bridge.kill()
  })
  await once(bridge.stderr, 'data')
  const file = join(dir, 'bundle.json')
  writeFileSync(
    file,
    JSON.stringify({
      name: 'Example trial',
      lines: [{ label: 'writer', provider: 'github_read', operations: ['github.user.get'], hours: 1 }],
    }),
  )
  const codes = join(dir, 'codes')
  const sent = await run(['bundle', 'submit', file, codes])
  assert.equal(sent.code, 0, sent.error)
  const link = sent.out.trim()
  assert.ok(link.startsWith(origin + '/bundles/'), link)
  const code = readFileSync(join(codes, 'line-001.code'), 'utf8')
  assert.equal(statSync(join(codes, 'line-001.code')).mode & 0o077, 0)
  assert.equal(sent.out.includes(code.trim()) || sent.error.includes(code.trim()), false)
  const index = JSON.parse(readFileSync(join(codes, 'bundle.json'), 'utf8'))
  assert.equal(index.lines[0].code_file, 'line-001.code')
  // An existing directory is never written into.
  assert.notEqual((await run(['bundle', 'submit', file, codes])).code, 0)

  const collecting = cli('bundle', 'collect')
  t.after(() => {
    collecting.kill()
  })
  const collected = once(collecting, 'close')
  collecting.stdin.end(code)
  await once(collecting.stderr, 'data')
  const connection = (
    await post(
      '/admin/connections',
      { provider: 'github_read', label: 'Example', external_identity: 'example', secret: 'synthetic' },
      cookie,
    )
  ).json().connection_id
  const approved = await post(
    '/admin/bundles/' + index.bundle_id + '/approve',
    { shown_sha256: index.sha256, connections: { github_read: connection } },
    cookie,
  )
  assert.equal(approved.statusCode, 200, approved.body)
  assert.equal((await collected)[0], 0)
  const who = await run(['whoami'])
  assert.equal(who.code, 0, who.error)
  assert.equal(JSON.parse(who.out).label, 'writer')
})
