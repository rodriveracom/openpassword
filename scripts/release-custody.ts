// Invoke as the dedicated relay identity. Read one bounded proof object on stdin.
import { openSync, readSync, closeSync } from 'node:fs'
import { Socket } from 'node:net'
import { custodyRequest } from '../server/custody-client.ts'
function read(fd: number, limit: number) {
  const data = Buffer.alloc(limit + 1)
  let used = 0
  while (used <= limit) {
    const n = readSync(fd, data, used, data.length - used, null)
    if (!n) return data.subarray(0, used)
    used += n
  }
  throw Error('limit')
}
try {
  const [path, key, file] = process.argv.slice(2)
  const input = JSON.parse(read(0, 16384).toString('utf8'))
  const fd = file ? openSync(file, 'r') : undefined
  const reviewed = fd === undefined ? Buffer.alloc(0) : read(fd, 8 * 1024 * 1024)
  if (fd !== undefined) closeSync(fd)
  const endpoint = path.startsWith('fd:')
    ? new Socket({ fd: Number(path.slice(3)), readable: true, writable: true })
    : path
  console.log(JSON.stringify(await custodyRequest(endpoint, key, input, reviewed)))
} catch {
  console.error('Release request refused. Check signer, proofs and reviewed file.')
  process.exitCode = 1
}
