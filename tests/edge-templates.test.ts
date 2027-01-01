import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const edge = (name: string) => readFileSync(join('deploy/edge', name), 'utf8')

test('the Caddy site forwards to the port the console unit listens on', () => {
  const unit = readFileSync('deploy/systemd/openpassword-web.service', 'utf8')
  const port = unit.match(/\bnext start -H 127\.0\.0\.1 -p (\d+)/)?.[1]
  assert.ok(port)
  const targets = [...edge('Caddyfile').matchAll(/^\s*reverse_proxy (\S+)$/gm)].map((m) => m[1])
  assert.deepEqual(targets, ['127.0.0.1:' + port])
  assert.match(edge('Caddyfile'), /^vault\.example\.com \{$/m)
})

test('the network policy example parses and opens only SSH and HTTPS', () => {
  const body = edge('network-policy.example.hujson')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,(\s*[\]}])/g, '$1')
  const policy = JSON.parse(body) as {
    grants: { src: string[]; dst: string[]; ip: string[] }[]
    tests: { src: string; deny?: string[] }[]
  }
  assert.deepEqual([...new Set(policy.grants.flatMap((g) => g.ip))].sort(), ['tcp:22', 'tcp:443'])
  assert.deepEqual(
    policy.grants.map((g) => [g.src, g.dst, g.ip]),
    [
      [['tag:openpassword-client'], ['tag:openpassword'], ['tcp:443']],
      [['autogroup:admin'], ['tag:openpassword'], ['tcp:22', 'tcp:443']],
    ],
  )
  // The fragment must keep a test that fails while some broader rule still reaches the host.
  const unrelated = policy.tests.find((t) => t.src === 'tag:openpassword-unrelated')
  assert.deepEqual(unrelated?.deny, ['tag:openpassword:22', 'tag:openpassword:443'])
})

test('every tracked file that ships is in the public source download', (t) => {
  // An extracted source copy has no history to compare with.
  if (!existsSync('.git')) return t.skip('not a git checkout')
  const payload = readFileSync('scripts/package.sh', 'utf8').match(/^payload=\(([^)]+)\)$/m)?.[1]
  assert.ok(payload)
  const shipped = execFileSync('git', ['ls-files', '--', ...payload.split(' ')], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
  assert.ok(shipped.includes('deploy/edge/Caddyfile'))
  execFileSync(process.execPath, ['--import', 'tsx', 'scripts/source.ts'], { stdio: 'pipe' })
  const listed = execFileSync('tar', ['-tzf', 'public/openpassword-source.tar.gz'], {
    encoding: 'utf8',
  }).split('\n')
  // The public archive includes the tests and their keeper imports even
  // though the keeper is outside the broker's runtime payload.
  for (const required of [
    'deploy/systemd/ac.zeo.openpassword.custody.socket',
    'keeper/keeper.ts',
    'keeper/linux.ts',
    'keeper/macos.ts',
    'native/Cargo.lock',
    'native/src/bin/openpassword-custody.rs',
  ]) assert.ok(listed.includes(required), required)
  assert.deepEqual(
    shipped.filter((name) => !listed.includes(name)),
    [],
  )
})

test('the boot wait succeeds once the interface has an address and fails without one', () => {
  const line = edge('caddy-wait-for-interface.conf').match(/^ExecStartPre=\/bin\/sh -c '(.*)'$/m)?.[1]
  assert.ok(line)
  // systemd turns $$ into $ before the shell sees it.
  const script = line.replaceAll('$$', '$')
  // Stand-ins for ip and sleep, left in the temporary folder for the system to clear.
  const dir = mkdtempSync(join(tmpdir(), 'op-edge-'))
  const stub = (name: string, body: string) => {
    writeFileSync(join(dir, name), '#!/bin/sh\n' + body + '\n')
    chmodSync(join(dir, name), 0o755)
  }
  stub('sleep', 'exit 0')
  const run = () =>
    execFileSync('/bin/sh', ['-c', script], {
      env: { ...process.env, PATH: dir + ':/usr/bin:/bin', OPENPASSWORD_BIND_INTERFACE: 'example0' },
    })
  // Answers only the exact question about the named interface.
  stub('ip', '[ "$*" = "-4 -o addr show dev example0" ] && echo "2: example0 inet 192.0.2.10/32"')
  run()
  stub('ip', 'exit 1')
  assert.throws(run)
})
