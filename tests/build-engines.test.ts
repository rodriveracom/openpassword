import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('the gateway build keeps its flags from a path with spaces, whatever the caller exported', () => {
  const base = mkdtempSync(join(tmpdir(), 'op-engines-'))
  const root = join(base, 'a checkout')
  const cargoHome = join(base, 'a cargo home')
  const tools = join(base, 'tools')
  for (const dir of [join(root, 'scripts'), join(root, 'engines'), tools])
    mkdirSync(dir, { recursive: true })
  copyFileSync('scripts/build-engines.sh', join(root, 'scripts/build-engines.sh'))
  // Stand-ins: cargo records the flags it was given, one to a line, and leaves a binary where asked.
  const stubs = {
    rustc: 'if [ "$1" = -vV ]; then echo "host: stand-in"; else echo "rustc 1.97.0 (stand-in)"; fi',
    cargo: `printf '%s' "$CARGO_ENCODED_RUSTFLAGS" | tr '\\037' '\\n' > "$RECORD"
out="$CARGO_TARGET_DIR/stand-in/release"
mkdir -p "$out" && : > "$out/dostoevsky-gateway" && : > "$out/ephemeral"`,
  }
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(tools, name), '#!/bin/sh\n' + body + '\n')
    chmodSync(join(tools, name), 0o755)
  }
  const record = join(base, 'flags')
  const run = spawnSync('/bin/sh', [join(root, 'scripts/build-engines.sh')], {
    env: {
      ...process.env,
      PATH: tools + ':/usr/bin:/bin',
      HOME: base,
      CARGO_HOME: cargoHome,
      CARGO_ENCODED_RUSTFLAGS: '-Cdebuginfo=2',
      RUSTFLAGS: '-Cdebuginfo=1',
      RECORD: record,
    },
    encoding: 'utf8',
    timeout: 30000,
  })
  assert.equal(run.status, 0, run.stderr)
  // The script resolves its own folder, which on macOS names the temporary folder through /private.
  const flags = readFileSync(record, 'utf8').split('\n').filter(Boolean)
  assert.equal(flags[0], '--remap-path-prefix=' + cargoHome + '=/cargo')
  assert.match(flags[1], /^--remap-path-prefix=.*\/a checkout\/engines\/rust-build=\/target$/)
  assert.deepEqual(
    flags.slice(2, -1),
    process.platform === 'linux' ? ['-C', 'target-feature=+crt-static'] : [],
  )
})
