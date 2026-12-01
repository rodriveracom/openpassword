// Hands a broker a socket away from the loopback address while a caller is already waiting on it, and reports what the
// broker did.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const fixture = (name: string) => fileURLToPath(new URL('./' + name, import.meta.url))

export async function foreignSocket() {
  const dir = mkdtempSync(join(tmpdir(), 'op-foreign-'))
  const child = spawn(
    'python3',
    [fixture('hold-socket.py'), '0.0.0.0', process.execPath, '--import', 'tsx', fixture('held-broker.ts'), dir],
    { cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'] },
  )
  const exited = new Promise((done) => child.once('close', done))
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => {
    const line = await Promise.race([lines.next(), sleep(40000, undefined, { ref: false })])
    if (!line || line.done) throw Error('The holder did not answer')
    return String(line.value)
  }
  let caller: ReturnType<typeof connect> | undefined
  try {
    const port = Number(await next())
    caller = connect(port, '127.0.0.1')
    let answer = ''
    caller.setEncoding('utf8').on('data', (chunk) => (answer += chunk))
    // The holder keeps the socket, so the connection may stay open or be reset; only an answer matters.
    caller.on('error', () => {})
    await Promise.race([
      new Promise<void>((done) => caller!.once('connect', () => done())),
      sleep(5000, undefined, { ref: false }).then(() => Promise.reject(Error('No connection'))),
    ])
    caller.write('GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
    child.stdin.write('start\n')
    const refused = await next()
    child.stdin.write('wait\n')
    const exit = Number(await next())
    // An answer sent before the exit may still be on its way.
    await sleep(200)
    return { refused, answered: answer !== '', exit }
  } finally {
    caller?.destroy()
    child.stdin.end()
    await exited
    rmSync(dir, { recursive: true, force: true })
  }
}
