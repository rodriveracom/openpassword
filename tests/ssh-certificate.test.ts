import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  authorityLine,
  principal,
  publicKey,
  sources,
  SshError,
  userCertificate,
  type Intent,
} from '../server/ssh-certificate.ts'

const authority = generateKeyPairSync('ed25519').privateKey
// A fresh public key line; the authority's format is the same as any user's.
const subject = () => authorityLine(generateKeyPairSync('ed25519').privateKey)
const now = () => Math.floor(Date.now() / 1000)
const intent = (over: Partial<Intent> = {}): Intent => ({
  publicKey: subject(),
  serial: 7n,
  keyId: 'openpassword:request-1:grant-1',
  principal: 'deploy',
  sources: ['127.0.0.1/32'],
  issuedAt: now(),
  lifetime: 900,
  notAfter: now() + 86400,
  ...over,
})
const code = (expected: SshError['code']) => (error: unknown) =>
  error instanceof SshError && error.code === expected

function reader(bytes: Buffer) {
  let at = 0
  const take = (count: number) => {
    assert.ok(at + count <= bytes.length, 'truncated')
    return bytes.subarray(at, (at += count))
  }
  return {
    string: () => take(take(4).readUInt32BE()),
    uint32: () => take(4).readUInt32BE(),
    uint64: () => take(8).readBigUInt64BE(),
    offset: () => at,
    done: () => at === bytes.length,
  }
}

test('a certificate says exactly what was asked and is signed by the authority', () => {
  const asked = intent({ sources: ['127.0.0.1/32', '2001:db8::/64'] })
  const made = userCertificate(authority, asked)
  const [type, text] = made.line.split(' ')
  assert.equal(type, 'ssh-ed25519-cert-v01@openssh.com')
  const bytes = Buffer.from(text, 'base64')
  const r = reader(bytes)
  assert.equal(String(r.string()), type)
  assert.equal(r.string().length, 32)
  assert.deepEqual(r.string(), publicKey(asked.publicKey))
  assert.equal(r.uint64(), 7n)
  assert.equal(r.uint32(), 1)
  assert.equal(String(r.string()), asked.keyId)
  const principals = reader(r.string())
  assert.equal(String(principals.string()), 'deploy')
  assert.ok(principals.done())
  assert.equal(r.uint64(), BigInt(asked.issuedAt - 60))
  assert.equal(r.uint64(), BigInt(asked.issuedAt + 900))
  const options = reader(r.string())
  assert.equal(String(options.string()), 'source-address')
  assert.equal(String(reader(options.string()).string()), '127.0.0.1/32,2001:db8::/64')
  assert.ok(options.done())
  assert.equal(r.string().length, 0, 'no extensions')
  assert.equal(r.string().length, 0, 'reserved')
  assert.equal(String(r.string().toString('base64')), authorityLine(authority).split(' ')[1])
  const signed = bytes.subarray(0, r.offset())
  const signature = reader(r.string())
  assert.equal(String(signature.string()), 'ssh-ed25519')
  assert.ok(verify(null, signed, createPublicKey(authority), signature.string()))
  assert.ok(r.done())
})

test('the authority line is the same from either half of the key', () => {
  assert.equal(authorityLine(createPublicKey(authority)), authorityLine(authority))
  assert.throws(
    () => authorityLine(generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey),
    code('ssh_target_invalid'),
  )
})

test('a certificate never outlives its limit', () => {
  const issuedAt = now()
  const made = userCertificate(authority, intent({ issuedAt, notAfter: issuedAt + 100 }))
  assert.equal(made.validBefore, issuedAt + 100)
  assert.equal(made.validAfter, issuedAt - 60)
})

test('only one plain ed25519 public key is accepted', () => {
  const good = subject()
  assert.equal(publicKey(good).length, 32)
  const blob = Buffer.from(good.split(' ')[1], 'base64')
  const longer = Buffer.concat([blob, Buffer.from([0])]).toString('base64')
  for (const bad of [
    '',
    good + ' comment',
    good + '\n',
    good + '\n' + good,
    'from="192.0.2.1" ' + good,
    good.replace('ssh-ed25519', 'ssh-rsa'),
    'ssh-ed25519 ' + longer,
    'ssh-ed25519 ' + blob.subarray(0, 50).toString('base64'),
    'ssh-ed25519 ' + Buffer.alloc(51).toString('base64'),
  ])
    assert.throws(() => publicKey(bad), code('ssh_public_key_invalid'), JSON.stringify(bad))
})

test('source prefixes are few, narrow and exact', () => {
  assert.equal(sources(['192.0.2.8/29', '2001:db8:1:2::/64']), '192.0.2.8/29,2001:db8:1:2::/64')
  assert.equal(sources(['::1/128']), '::1/128')
  for (const bad of [
    [],
    Array(5).fill('192.0.2.1/32'),
    ['192.0.2.1'],
    ['192.0.2.0/28'],
    ['0.0.0.0/0'],
    ['192.0.2.1/29'],
    ['192.0.2.1/33'],
    ['2001:db8::/63'],
    ['2001:db8::1/64'],
    ['::ffff:192.0.2.1/128'],
    ['fe80::1%eth0/128'],
    ['example.com/32'],
    ['192.0.2.1/32,198.51.100.1/32'],
    ['!192.0.2.1/32'],
  ])
    assert.throws(() => sources(bad), code('ssh_target_invalid'), JSON.stringify(bad))
})

test('the principal is one account other than root', () => {
  assert.equal(principal('site_a-1'), 'site_a-1')
  for (const bad of ['root', '', 'a,b', 'Deploy', '0', 'a b', '*', 'x'.repeat(33)])
    assert.throws(() => principal(bad), code('ssh_target_invalid'), JSON.stringify(bad))
})

test('lifetime, serial, key identifier and signer are bounded', () => {
  for (const over of [
    { lifetime: 59 },
    { lifetime: 3601 },
    { lifetime: 90.5 },
    { notAfter: now() - 1 },
  ])
    assert.throws(() => userCertificate(authority, intent(over)), code('ssh_lifetime_invalid'))
  for (const over of [{ serial: 0n }, { serial: 1n << 63n }, { keyId: 'a b' }, { keyId: '' }])
    assert.throws(() => userCertificate(authority, intent(over)), code('ssh_target_invalid'))
  assert.throws(
    () => userCertificate(createPublicKey(authority), intent()),
    code('ssh_target_invalid'),
  )
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  assert.throws(() => userCertificate(rsa, intent()), code('ssh_target_invalid'))
})

// The rest is OpenSSH's own judgement of the bytes. A Linux gate host has both programs; elsewhere it is skipped.
const tool = (name: string) =>
  ['/usr/bin/', '/usr/sbin/', '/usr/local/bin/', '/usr/local/sbin/']
    .map((dir) => dir + name)
    .find((path) => existsSync(path))
const keygen = tool('ssh-keygen')
const ssh = tool('ssh')
const sshd = tool('sshd')
const noServer =
  process.platform !== 'linux' || !keygen || !ssh || !sshd ? 'needs Linux with OpenSSH' : false

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'op-ssh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function newKey(path: string) {
  const made = spawnSync(keygen!, ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', path])
  assert.equal(made.status, 0, String(made.stderr))
  return readFileSync(path + '.pub', 'utf8').trim().split(' ').slice(0, 2).join(' ')
}

test('ssh-keygen reads the certificate', { skip: keygen ? false : 'needs ssh-keygen' }, (t) => {
  const dir = scratch(t)
  const file = join(dir, 'id-cert.pub')
  writeFileSync(file, userCertificate(authority, intent()).line + '\n')
  const read = spawnSync(keygen!, ['-L', '-f', file], { encoding: 'utf8' })
  assert.equal(read.status, 0, read.stderr)
  assert.match(read.stdout, /user certificate/)
  assert.match(read.stdout, /Key ID: "openpassword:request-1:grant-1"/)
  assert.match(read.stdout, /Serial: 7/)
  assert.match(read.stdout, /Principals:\s+deploy/)
  assert.match(read.stdout, /source-address 127\.0\.0\.1\/32/)
  assert.match(read.stdout, /Extensions: \(none\)/)
})

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  server.close()
  await once(server, 'close')
  return port
}

test(
  'a throwaway sshd admits the certificate for the host command and refuses the rest',
  { skip: noServer },
  async (t) => {
    const dir = scratch(t)
    const hostLine = newKey(join(dir, 'host'))
    const userLine = newKey(join(dir, 'id'))
    const port = await freePort()
    const user = userInfo().username
    writeFileSync(join(dir, 'authority.pub'), authorityLine(authority) + '\n')
    writeFileSync(join(dir, 'principals'), 'deploy\n')
    writeFileSync(join(dir, 'revoked'), '')
    writeFileSync(join(dir, 'known'), '[127.0.0.1]:' + port + ' ' + hostLine + '\n')
    // From 9.8, sshd shuts out an address after a few failed logins. Left on, the later refusals here would be that
    // and not its judgement of each certificate.
    const [, major, minor] = /OpenSSH_(\d+)\.(\d+)/.exec(
      String(spawnSync(sshd!, ['-V']).stderr),
    ) ?? ['', '0', '0']
    const penalties = Number(major) > 9 || (Number(major) === 9 && Number(minor) >= 8)
    writeFileSync(
      join(dir, 'sshd_config'),
      [
        'ListenAddress 127.0.0.1',
        'Port ' + port,
        'HostKey ' + join(dir, 'host'),
        'PidFile ' + join(dir, 'sshd.pid'),
        'UsePAM no',
        // The files sit under a temporary directory, which strict ownership checks would reject.
        'StrictModes no',
        'PubkeyAuthentication yes',
        'AuthenticationMethods publickey',
        'PasswordAuthentication no',
        'KbdInteractiveAuthentication no',
        'AuthorizedKeysFile none',
        'AuthorizedKeysCommand none',
        'AuthorizedPrincipalsCommand none',
        'TrustedUserCAKeys ' + join(dir, 'authority.pub'),
        'AuthorizedPrincipalsFile ' + join(dir, 'principals'),
        'RevokedKeys ' + join(dir, 'revoked'),
        'DisableForwarding yes',
        'PermitTTY no',
        'PermitUserRC no',
        'ForceCommand echo host-command',
        ...(penalties ? ['PerSourcePenalties no'] : []),
        '',
      ].join('\n'),
    )
    const server = spawn(sshd!, ['-D', '-e', '-f', join(dir, 'sshd_config')], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let log = ''
    server.stderr.on('data', (chunk) => (log += chunk))
    t.after(async () => {
      if (server.exitCode !== null || server.signalCode !== null) return
      server.kill()
      await once(server, 'exit')
    })
    for (let waited = 0; !log.includes('Server listening'); waited += 50) {
      assert.ok(server.exitCode === null && waited < 10000, 'sshd did not start: ' + log)
      await sleep(50)
    }
    const login = (line: string) => {
      writeFileSync(join(dir, 'id-cert.pub'), line + '\n')
      return spawnSync(
        ssh!,
        [
          '-F', '/dev/null',
          '-p', String(port),
          '-i', join(dir, 'id'),
          '-o', 'CertificateFile=' + join(dir, 'id-cert.pub'),
          '-o', 'IdentitiesOnly=yes',
          '-o', 'IdentityAgent=none',
          '-o', 'UserKnownHostsFile=' + join(dir, 'known'),
          '-o', 'GlobalKnownHostsFile=/dev/null',
          '-o', 'StrictHostKeyChecking=yes',
          '-o', 'BatchMode=yes',
          user + '@127.0.0.1',
          'echo requested-command',
        ],
        { encoding: 'utf8', timeout: 20000 },
      )
    }
    const made = (over: Partial<Intent> = {}, signer = authority) =>
      userCertificate(signer, intent({ publicKey: userLine, ...over })).line

    const accepted = login(made())
    assert.equal(accepted.status, 0, accepted.stderr + log)
    assert.equal(accepted.stdout, 'host-command\n')

    const refused = (name: string, line: string) => {
      const result = login(line)
      assert.notEqual(result.status, 0, name + ' was admitted')
      assert.equal(result.stdout, '', name)
      assert.match(result.stderr, /Permission denied/, name + ': ' + result.stderr + log)
    }
    refused('an expired certificate', made({ issuedAt: now() - 7200 }))
    refused('another principal', made({ principal: 'someone-else' }))
    refused('another source address', made({ sources: ['192.0.2.1/32'] }))
    refused('another authority', made({}, generateKeyPairSync('ed25519').privateKey))
    const [type, text] = made().split(' ')
    const altered = Buffer.from(text, 'base64')
    altered[altered.length - 1] ^= 1
    refused('altered bytes', type + ' ' + altered.toString('base64'))
    // The server is still serving, so the refusals around this one are its judgement and not its absence.
    assert.equal(login(made()).stdout, 'host-command\n')
    writeFileSync(join(dir, 'revoked'), authorityLine(authority) + '\n')
    refused('a revoked authority', made())
  },
)
