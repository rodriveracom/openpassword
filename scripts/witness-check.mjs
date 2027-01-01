import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const env = { ...process.env }
if (process.argv[2]) env.OPENPASSWORD_NATIVE_BIN = dirname(resolve(process.argv[2]))
const check = spawnSync('python3', [fileURLToPath(new URL('./custody-check.py', import.meta.url))], {
  stdio: 'inherit',
  env,
})
if (check.error) throw check.error
process.exitCode = check.status ?? 1
