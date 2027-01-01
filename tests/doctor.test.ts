import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

// Runs the doctor with a PATH that holds only stand-in tools. The folders are left for the system to clear.
function doctor(tools: Record<string, string>, script = resolve('scripts/doctor.sh')) {
  const dir = mkdtempSync(join(tmpdir(), 'op-doctor-'))
  for (const [name, output] of Object.entries(tools)) {
    writeFileSync(join(dir, name), "#!/bin/sh\nprintf '%s\\n' '" + output + "'\n")
    chmodSync(join(dir, name), 0o755)
  }
  const run = spawnSync('/bin/sh', [script], {
    env: { ...process.env, PATH: dir },
    encoding: 'utf8',
    timeout: 30000,
  })
  return { code: run.status, out: run.stdout }
}

const good = {
  node: 'v24.19.0',
  npm: '',
  cargo: '',
  make: '',
  rustc: 'rustc 1.97.0 (stand-in)',
}

test('required tools that are present and new enough pass, and missing optional tools are notes', () => {
  const { code, out } = doctor(good)
  assert.equal(code, 0, out)
  assert.match(out, /^ok {7}node 24\.19\.0$/m)
  assert.match(out, /^ok {7}rust 1\.97\.0$/m)
  assert.match(out, /^note {5}borg not found/m)
  assert.doesNotMatch(out, /MISSING/)
})

test('an old, unreadable, or absent required tool fails', () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ ...good, node: 'v22.1.0' }, /node 22\.1\.0 is older than 24/],
    [{ ...good, node: 'surprise' }, /node: could not read its version/],
    [{ ...good, rustc: 'rustc 1.96.0 (stand-in)' }, /MISSING {2}rust 1\.97\.0/],
    [{ node: good.node, npm: '', make: '' }, /MISSING {2}rust 1\.97\.0/],
  ]
  for (const [tools, line] of cases) {
    const { code, out } = doctor(tools)
    assert.equal(code, 1, out)
    assert.match(out, line)
  }
})
