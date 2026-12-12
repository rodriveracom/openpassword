import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// scripts/package.sh builds in one fixed directory, or in the one OPENPASSWORD_BUILD_DIR names. These run a
// copy of it far enough to take or be refused its directory, in a throwaway repository that holds nothing
// to build. The copy is given a build directory of its own through that variable, so that a test run never
// meets a real build or another test run.
const script = fileURLToPath(new URL('../scripts/package.sh', import.meta.url))
const fixed = /^build=\$\{OPENPASSWORD_BUILD_DIR:-\/tmp\/openpassword-release-build\}$/m
const skip = process.platform !== 'linux' && 'releases are built on Linux only'

// Resolves when the holder says it has the lock; fails when it ends, cannot start or says nothing.
function holding(holder: ChildProcessByStdio<Writable, Readable, null>) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the lock holder said nothing')), 10000)
    const settle = (error?: Error) => {
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }
    createInterface({ input: holder.stdout }).once('line', () => settle())
    holder.once('error', settle)
    holder.once('exit', (code) => settle(new Error('the lock holder ended first, status ' + code)))
  })
}

test('a release build refuses while another holds the lock, and after a killed build', { skip, timeout: 120000 }, async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'op-package-')),
    repo = join(scratch, 'repo'),
    build = join(scratch, 'release-build'),
    lock = build + '.lock'
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  const source = readFileSync(script, 'utf8')
  // The default stays the fixed /tmp path; the override is what these runs use.
  assert.match(source, fixed)
  // The copy accepts whichever Node runs the tests; the release pin is not what is under test.
  const copy = source.replace(/^NODE_PIN=.*$/m, 'NODE_PIN=' + process.version)
  writeFileSync(join(repo, 'scripts/package.sh'), copy)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo })
  writeFileSync(join(repo, 'package.json'), '{"version":"0.0.0"}\n')
  writeFileSync(join(repo, '.gitignore'), 'dist-release/\n')
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'script only')
  const run = (dir = build) =>
    spawnSync('bash', ['scripts/package.sh', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, OPENPASSWORD_BUILD_DIR: dir },
    })

  // A malformed build directory is refused before anything is taken or changed.
  for (const bad of ['relative/dir', build + '/../x', build + '/', build + '//x', build + '/.', join(scratch, 'no-parent', 'x')]) {
    const refused = run(bad)
    assert.equal(refused.status, 1, bad)
    assert.match(refused.stderr, /OPENPASSWORD_BUILD_DIR must be|the parent of/, bad)
    assert.equal(existsSync(bad.startsWith('/') ? bad : join(repo, bad)), false, bad)
  }
  assert.equal(existsSync(lock), false)

  const holder = spawn('flock', ['-n', lock, 'sh', '-c', 'echo held; read line'], { stdio: ['pipe', 'pipe', 'inherit'] })
  // Not events.once: that rejects on a spawn error before anything awaits it; holding() reports that error.
  const closed = new Promise<void>((done) => holder.once('close', () => done()))
  t.after(() => holder.stdin.end())
  await holding(holder)
  const busy = run()
  assert.equal(busy.status, 1)
  assert.match(busy.stderr, /another build holds/)
  assert.equal(existsSync(build), false)
  assert.equal(existsSync(join(repo, 'dist-release')), false)
  holder.stdin.end('\n')
  await closed

  mkdirSync(build, { mode: 0o700 })
  writeFileSync(join(build, 'left-behind'), 'x')
  const stale = run()
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /left by a stopped build/)
  assert.equal(readFileSync(join(build, 'left-behind'), 'utf8'), 'x')
  assert.equal(existsSync(join(repo, 'dist-release')), false)
  rmSync(build, { recursive: true })

  // With neither, it takes the directory, fails for want of anything to build, and lets both go.
  const free = run()
  assert.notEqual(free.status, 0)
  assert.doesNotMatch(free.stderr, /another build holds|left by a stopped build/)
  assert.match(free.stderr, /check-dependency-age/)
  assert.equal(existsSync(build), false)
  assert.equal(spawnSync('flock', ['-n', lock, 'true']).status, 0)
  assert.equal(existsSync(lock), true)

  // What an earlier build left in the output must survive every refusal below.
  const out = join(repo, 'dist-release'),
    kept = join(out, 'kept')
  mkdirSync(out, { recursive: true })
  writeFileSync(kept, 'x')

  // Another build of this checkout, given another scratch directory: the output is shared, so it is refused.
  const writer = spawn('flock', ['-n', repo, 'sh', '-c', 'echo held; read line'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const released = new Promise<void>((done) => writer.once('close', () => done()))
  t.after(() => writer.stdin.end())
  await holding(writer)
  const second = run(join(scratch, 'other-build'))
  assert.equal(second.status, 1)
  assert.match(second.stderr, /another build is writing/)
  assert.equal(existsSync(join(scratch, 'other-build')), false)
  assert.equal(readFileSync(kept, 'utf8'), 'x')
  writer.stdin.end('\n')
  await released

  // A scratch directory in the output, named directly or through a link, would be removed with it.
  symlinkSync(out, join(scratch, 'link'))
  for (const inside of [out + '/scratch', join(scratch, 'link', 'scratch')]) {
    const refused = run(inside)
    assert.equal(refused.status, 1, inside)
    assert.match(refused.stderr, /must not be inside/, inside)
    assert.equal(existsSync(inside), false, inside)
    assert.equal(existsSync(inside + '.lock'), false, inside)
    assert.equal(readFileSync(kept, 'utf8'), 'x', inside)
  }
})
