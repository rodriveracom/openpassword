import type { ChildProcess, ExecFileException } from 'node:child_process'

// Keep a byte-bounded tail, even when a child writes a single huge line.
export function tail(previous: string, part: Buffer) {
  const next = Buffer.concat([Buffer.from(previous), part.subarray(-8192)])
  return next.subarray(-8192).toString('utf8')
}

// Never print raw argv, error.message, stdout, or arbitrary credential material.
// Extract known diagnostic phrases and OS codes from the final 8 KiB.
export function diagnostic(stderr: string) {
  const safe = Buffer.from(stderr)
    .subarray(-8192)
    .toString('utf8')
    .match(
      /\b(?:EACCES|EPERM|ENOENT|EADDRINUSE|ECONNREFUSED|ETIMEDOUT|EPIPE|ERR_[A-Z_]{1,48}|Host bridge could not listen|permission denied|operation not permitted|connection refused|socket hang up|HTTP [45]\d\d|invalid argument|timed out)\b/gi,
    )
  return safe ? [...new Set(safe)].slice(-12).join(', ') : 'no recognized diagnostic'
}
export function cliFailure(error: ExecFileException, stderr: string) {
  return Error(
    `Test CLI failed (exit ${error.code ?? '-'}, signal ${error.signal ?? '-'}): ${diagnostic(stderr)}`,
  )
}
export function bridgeReady(child: ChildProcess) {
  return new Promise<void>((resolve, reject) => {
    let last = ''
    const timer = setTimeout(() => fail('timeout'), 15000)
    function fail(reason: string) {
      clearTimeout(timer)
      reject(Error(`Host bridge failed (${reason}): ${diagnostic(last)}`))
    }
    child.once('error', (e: NodeJS.ErrnoException) => fail(e.code ?? 'spawn'))
    child.once('close', (code, signal) => fail(`exit ${code}, signal ${signal}`))
    child.stderr!.on('data', (chunk: Buffer) => {
      last = tail(last, chunk)
      if (/(?:^|\n)Host bridge ready: /.test(last)) {
        clearTimeout(timer)
        resolve()
      }
    })
  })
}
