import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const secret = 'OPENPASSWORD_WEB_ORIGIN=https://not-to-be-printed.example.com'

const socket = (address: string, pid: number) =>
  'LISTEN 0 511 ' + address + ' 0.0.0.0:* users:(("node",pid=' + pid + ',fd=18))'

// Stand-ins for a healthy installation on non-default ports. Each test replaces what it needs.
const healthy: Record<string, string> = {
  id: 'echo 0',
  systemctl: `case "$*" in
"is-active --quiet "*) exit 0 ;;
*EnvironmentFiles*) : ;;
*UnsetEnvironment*) : ;;
*Environment*) echo "OPENPASSWORD_HOME=/var/lib/openpassword ${secret} OPENPASSWORD_PORT=4200" ;;
*ExecStart*) echo "{ path=/opt/node ; argv[]=/opt/node next start -H 127.0.0.1 -p 3100 ; ignore_errors=no }" ;;
*) exit 1 ;;
esac`,
  ss: `echo '${socket('127.0.0.1:4200', 11)}'
echo '${socket('[::1]:3100', 22)}'
echo '${socket('0.0.0.0:22', 33)}'`,
  ps: `case "$*" in
*11) echo openpassword-broker.service ;;
*22 | *23) echo openpassword-web.service ;;
*33) echo ssh.service ;;
*) exit 1 ;;
esac`,
  curl: `echo '{"status":"ok"}'`,
  stat: `case "$*" in *" /var/lib/openpassword") echo '700 directory' ;; *) exit 1 ;; esac`,
}

// The stand-in folders are left for the system to clear.
function verify(changes: Record<string, string> = {}, args: string[] = [], flags: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'op-verify-'))
  for (const [name, body] of Object.entries({ ...healthy, ...changes })) {
    writeFileSync(join(dir, name), '#!/bin/sh\n' + body + '\n')
    chmodSync(join(dir, name), 0o755)
  }
  const run = spawnSync('/bin/sh', [...flags, resolve('deploy/verify-install.sh'), ...args], {
    env: { ...process.env, PATH: dir },
    encoding: 'utf8',
    timeout: 30000,
  })
  return { code: run.status, out: run.stdout + run.stderr }
}

test('a healthy installation on its own ports passes and prints no setting', () => {
  const { code, out } = verify()
  assert.equal(code, 0, out)
  assert.match(out, /^ok {4}both units listen on loopback only$/m)
  assert.match(out, /^ok {4}state directory is closed/m)
  assert.doesNotMatch(out, /FAIL|not-to-be-printed/)
})

test('no setting appears in output, errors, or a shell trace', () => {
  const cases: Record<string, string>[] = [
    {},
    { stat: 'exit 1' },
    { ss: 'exit 1' },
    { systemctl: healthy.systemctl.replace('PORT=4200', 'PORT=oops') },
  ]
  for (const changes of cases)
    for (const flags of [[], ['-x'], ['-v'], ['-a', '-x']])
      assert.doesNotMatch(verify(changes, [], flags).out, /not-to-be-printed/)
})

test('each broken condition fails', () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ id: 'echo 1000' }, /run as root/],
    [{ systemctl: 'exit 1' }, /port could not be read from the unit/],
    [{ ss: 'exit 1' }, /ss failed/],
    [{ ss: 'exit 0' }, /ss reported nothing/],
    [{ ps: 'exit 1' }, /could not tell which unit/],
    // A further listener of a unit, on another port and beyond loopback.
    [{ ss: healthy.ss + `\necho '${socket('0.0.0.0:9000', 23)}'` }, /web\.service listens beyond loopback on 0\.0\.0\.0:9000/],
    [{ ss: healthy.ss + `\necho '${socket('*:4200', 11)}'` }, /broker\.service listens beyond loopback/],
    [{ ss: `echo '${socket('127.0.0.1:4141', 11)}'` }, /broker is not listening on port 4200/],
    [{ curl: `echo '{"status":"draining"}'` }, /broker health is not ok/],
    [{ curl: 'exit 7' }, /health does not answer/],
    [{ stat: `echo '750 directory'` }, /mode 750 lets group or others in/],
    [{ stat: `echo '600 regular file'` }, /path is not a directory/],
    // The unit points somewhere else: the directory it names is the one checked.
    [
      { systemctl: healthy.systemctl.replace('HOME=/var/lib/openpassword', 'HOME=/srv/elsewhere') },
      /mode could not be read/,
    ],
    [
      { systemctl: healthy.systemctl.replace('*EnvironmentFiles*) : ;;', '*EnvironmentFiles*) echo /etc/x.env ;;') },
      /could not be settled from the broker unit/,
    ],
    [{ stat: 'exit 1' }, /mode could not be read/],
  ]
  for (const [changes, line] of cases) {
    const { code, out } = verify(changes)
    assert.equal(code, 1, out)
    assert.match(out, line)
    assert.doesNotMatch(out, /not-to-be-printed/)
  }
})

test('a state directory given by the caller is used only when the unit does not contradict it', () => {
  assert.equal(verify({}, ['--state-dir', '/var/lib/openpassword']).code, 0)
  assert.match(verify({}, ['--state-dir', '/srv/other']).out, /could not be settled/)
  const fromFile = healthy.systemctl.replace('*EnvironmentFiles*) : ;;', '*EnvironmentFiles*) echo /etc/x.env ;;')
  assert.equal(verify({ systemctl: fromFile }, ['--state-dir', '/var/lib/openpassword']).code, 0)
})

test('a state directory the unit does not settle needs the caller, who may not contradict the unit', () => {
  const home = 'HOME=/var/lib/openpassword'
  const own = ['--state-dir', '/var/lib/openpassword']
  const other = ['--state-dir', '/srv/other']
  const refused = /could not be settled from the broker unit/
  const passes = /^ok {4}state directory is closed/m
  const unset = (entry: string) =>
    healthy.systemctl.replace('*UnsetEnvironment*) : ;;', '*UnsetEnvironment*) echo ' + entry + ' ;;')
  // Replaceable by a file: the caller names it, in agreement with the unit.
  const filed = healthy.systemctl.replace('*EnvironmentFiles*) : ;;', '*EnvironmentFiles*) echo /etc/x.env ;;')
  assert.match(verify({ systemctl: filed }).out, refused)
  assert.match(verify({ systemctl: filed }, own).out, passes)
  assert.match(verify({ systemctl: filed }, other).out, refused)
  // Removed by the unit: the caller names it, and the removed value is not held against that name.
  const gone = unset('OPENPASSWORD_HOME')
  assert.match(verify({ systemctl: gone }).out, refused)
  assert.match(verify({ systemctl: gone }, own).out, passes)
  const elsewhere = gone.replace('HOME=/var/lib/openpassword', 'HOME=/srv/stale')
  assert.match(verify({ systemctl: elsewhere }, own).out, passes)
  // Removal only of one particular value cannot be judged.
  for (const args of [[], own]) assert.match(verify({ systemctl: unset('OPENPASSWORD_HOME=/srv/b') }, args).out, refused)
  // Named, but quoted, escaped, or holding a space: nothing the caller says can be compared with it.
  for (const systemctl of [
    healthy.systemctl.replace('echo "OPENPASSWORD_' + home, `echo '"OPENPASSWORD_HOME=/var/lib/openpassword two"' "`),
    healthy.systemctl.replace(home, home + ' two'),
    healthy.systemctl.replace(home, 'HOME=/var/lib/openpassword\\\\x20two'),
  ]) {
    assert.notEqual(systemctl, healthy.systemctl)
    for (const args of [[], own]) {
      const { code, out } = verify({ systemctl }, args)
      assert.equal(code, 1, out)
      assert.match(out, refused)
      assert.doesNotMatch(out, /not-to-be-printed/)
    }
  }
  // A quoted list that does not name the directory at all leaves it to the caller.
  const unnamed = healthy.systemctl.replace('OPENPASSWORD_' + home, `OTHER='x'`)
  assert.match(verify({ systemctl: unnamed }).out, refused)
  assert.match(verify({ systemctl: unnamed }, own).out, passes)
})

test('from outside, HTTPS must give the health result and no service port may accept a connection', () => {
  const args = ['--outside', 'vault.example.com', '3100', '4200']
  // The stand-in refuses to answer unless the configuration file and proxies are switched off.
  const curl = (ports: string, https = `echo '{"status":"ok"}'`) =>
    `[ "$1 $2 $3" = "-q --noproxy *" ] || exit 99\ncase "$*" in *https://*) ${https} ;; *) ${ports} ;; esac`
  const result = (times: string, code: number) => `echo '${times}'; exit ${code}`
  for (const closed of [result('0.002 0.000000', 7), result('0.002 0.000000', 28)])
    assert.equal(verify({ curl: curl(closed) }, args).code, 0)
  // Connected, then silence: reachable, although curl reports a timeout.
  for (const open of [result('0.002 0.004', 28), result('0.002 0.004', 0), result('0.002 0.004', 52)])
    assert.match(verify({ curl: curl(open) }, args).out, /port 3100 is reachable/)
  for (const unknown of [result('0.000000 0.000000', 28), result('0.000000 0.000000', 6)])
    assert.match(verify({ curl: curl(unknown) }, args).out, /port 3100 could not be checked/)
  const redirect = verify({ curl: curl(result('0.002 0.000000', 7), `echo '<a href=x>moved</a>'`) }, args)
  assert.equal(redirect.code, 1)
  assert.match(redirect.out, /without the health result/)
  assert.equal(verify({ curl: 'exit 7' }, args).code, 1)
  assert.equal(verify({}, ['--outside', 'a/b', '1', '2']).code, 2)
  assert.equal(verify({}, ['--outside', 'vault.example.com']).code, 2)
})
