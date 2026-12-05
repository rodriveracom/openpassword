// A recording double of the agent HTTP API, for testing clients without a broker or a provider.
// It listens on loopback, holds no credential, calls nothing outside the process, and answers pairing, token,
// connection and operation requests with the broker's statuses and shapes. Operation results come from the test.
//
// Not covered: host proof, token expiry, resource limits, artifacts, uploads, models and delegation. The digests in
// its receipts are its own; do not compare them with a broker's.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

export type DoubleOperation = {
  /** Wait for `approve` before running, as a broker does for a write. */
  approval?: boolean
  /** The result of one run. Throwing records an uncertain outcome for a write and a safe failure for a read. */
  run: (args: Record<string, unknown>) => unknown
}
export type DoubleOptions = {
  operations: Record<string, DoubleOperation>
  connection?: { connection_id: string; provider: string; external_identity: string; label: string }
}
/** One request as the double saw it. Headers, tokens and pairing codes are never kept. */
export type DoubleRequest = {
  method: string
  path: string
  status: number
  operation_id?: string
  idempotency_key?: string
  arguments?: Record<string, unknown>
  outcome?: string
}

type Run = {
  id: string
  hash: string
  state: 'pending' | 'approved' | 'denied' | 'running' | 'done'
  outcome?: Record<string, unknown>
}
type Answer = { status: number; body?: unknown }

class Refused extends Error {
  constructor(
    readonly status: number,
    detail: string,
    /** The broker marks the refusals it wrote itself as public; a framework's own are not. */
    readonly mine = true,
  ) {
    super(detail)
  }
}
const refuse = (status: number, detail: string): never => {
  throw new Refused(status, detail)
}
const invalid = (status = 422, detail = 'Invalid input'): never => {
  throw new Refused(status, detail, false)
}
const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? '[' + value.map(canonical).join(',') + ']'
    : value && typeof value === 'object'
      ? '{' +
        Object.entries(value)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
          .join(',') +
        '}'
      : JSON.stringify(value ?? null)
const sha = (value: unknown) =>
  'sha256:' + createHash('sha256').update(canonical(value)).digest('hex')
const opaque = () => randomBytes(32).toString('base64url')
const text = (value: unknown): string =>
  typeof value === 'string' && value.trim() && value.length <= 200 ? value : invalid()
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : invalid()

async function read(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!request.headers['content-type']?.startsWith('application/json')) refuse(415, 'Use JSON')
  const parts: Buffer[] = []
  let size = 0
  for await (const part of request) {
    size += (part as Buffer).length
    if (size > 1_048_576) invalid(413, 'Request body is too large')
    parts.push(part as Buffer)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(parts).toString('utf8'))
  } catch {
    invalid(400, 'Invalid JSON')
  }
  return record(parsed)
}

export async function startDouble(options: DoubleOptions) {
  const connection = options.connection ?? {
    connection_id: 'con_example',
    provider: 'example',
    external_identity: 'person@example.com',
    label: 'Example',
  }
  const requests: DoubleRequest[] = []
  const pairs = new Map<string, { user_code: string; approved: boolean }>()
  const receipts = new Map<string, unknown>()
  const runs = new Map<string, Run>()
  const device = 'dev_' + randomUUID()
  let access = ''
  let refresh = ''
  let paused = false
  let revision = 1
  let origin = ''

  const issue = () => {
    access = opaque()
    refresh = opaque()
    return {
      device_id: device,
      access_token: access,
      refresh_token: refresh,
      access_expires_at: new Date(Date.now() + 900_000).toISOString(),
      refresh_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    }
  }
  const bearer = (request: IncomingMessage) => {
    const header = request.headers.authorization ?? ''
    if (!/^Bearer [A-Za-z0-9_-]+$/.test(header)) refuse(401, 'Device bearer required')
    if (!access || header.slice(7) !== access) refuse(401, 'Device access expired')
  }
  const fenced = (request: IncomingMessage) =>
    String(request.headers['openpassword-capabilities'] ?? '')
      .split(',')
      .some((value) => value.trim() === 'expected-binding')

  function invoke(
    request: IncomingMessage,
    path: string,
    body: Record<string, unknown>,
    seen: DoubleRequest,
  ) {
    const operation = text(body.operation_id)
    const key = text(body.idempotency_key)
    const args = record(body.arguments)
    Object.assign(seen, {
      operation_id: operation,
      idempotency_key: key,
      arguments: structuredClone(args),
    })
    if (path !== '/v1/operations/' + encodeURIComponent(operation) + ':invoke')
      refuse(400, 'Operation mismatch')
    const known = Object.hasOwn(options.operations, operation)
      ? options.operations[operation]
      : undefined
    if (body.connection_id !== connection.connection_id || !known)
      return refuse(403, 'Outside grant')
    const expect = body.expect === undefined ? undefined : record(body.expect)
    const hash = sha([operation, args, expect ?? null, body.connector_revision ?? null])
    const old = runs.get(key)
    if (old && old.hash !== hash) refuse(400, 'request_changed_under_key')
    if (old?.outcome) {
      const receipt = old.outcome.receipt as object | undefined
      return { ...old.outcome, ...(receipt ? { receipt: { ...receipt, replayed: true } } : {}) }
    }
    if (old?.state === 'running') return { status: 'ambiguous', execution_id: old.id }
    if (old?.state === 'denied') return { status: 'refused', execution_id: old.id }
    if (paused) refuse(423, 'Operation dispatch paused')
    if (
      expect &&
      (!fenced(request) ||
        expect.external_identity !== connection.external_identity ||
        expect.connection_revision !== String(revision))
    )
      refuse(400, 'connection_binding_changed')
    const run: Run = old ?? {
      id: 'exe_' + randomUUID(),
      hash,
      state: known.approval ? 'pending' : 'approved',
    }
    runs.set(key, run)
    if (run.state === 'pending')
      return {
        status: 'approval_required',
        execution_id: run.id,
        approval_url: origin + '/approvals/' + run.id,
      }
    run.state = 'running'
    try {
      const result = known.run(structuredClone(args))
      run.outcome = {
        status: 'confirmed',
        execution_id: run.id,
        result,
        receipt: { connector_revision: '1', request_digest: hash, result_digest: sha(result) },
      }
    } catch {
      run.outcome = {
        status: known.approval ? 'ambiguous' : 'failed_safe',
        execution_id: run.id,
        normalized_error: { code: 'REQUEST_REFUSED', message: 'provider_unavailable' },
      }
    }
    run.state = 'done'
    return run.outcome
  }

  async function answer(
    request: IncomingMessage,
    path: string,
    seen: DoubleRequest,
  ): Promise<Answer> {
    if (!path.startsWith('/v1/')) refuse(404, 'Not found')
    if (request.headers['openpassword-protocol-version'] !== '1')
      return {
        status: 426,
        body: {
          code: 'protocol_incompatible',
          reason: request.headers['openpassword-protocol-version']
            ? 'version_unsupported'
            : 'header_missing',
          required: 'OpenPassword-Protocol-Version: 1',
        },
      }
    if (request.method === 'GET' && path === '/v1/connections') {
      bearer(request)
      return {
        status: 200,
        body: [
          {
            ...connection,
            status: 'active',
            operations: Object.keys(options.operations),
            resources: [],
            ...(fenced(request) ? { connection_revision: String(revision) } : {}),
          },
        ],
      }
    }
    if (request.method !== 'POST') refuse(404, 'Not found')
    if (path === '/v1/device/revoke') {
      bearer(request)
      access = refresh = ''
      receipts.clear()
      return { status: 204 }
    }
    const body = await read(request)
    if (path === '/v1/device/authorizations') {
      text(body.device_name)
      const device_code = opaque()
      const user_code = randomBytes(5).toString('hex').toUpperCase()
      pairs.set(device_code, { user_code, approved: false })
      return {
        status: 200,
        body: {
          pairing_id: randomUUID(),
          device_code,
          user_code,
          verification_url: origin + '/device',
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          interval_seconds: 5,
        },
      }
    }
    if (path === '/v1/device/token') {
      const code = text(body.device_code)
      const attempt = request.headers['idempotency-key']
      const slot = attempt ? JSON.stringify([code, attempt]) : ''
      if (slot && receipts.has(slot)) return { status: 200, body: receipts.get(slot) }
      const pair = pairs.get(code) ?? refuse(400, 'Expired pairing')
      if (!pair.approved) return { status: 428, body: { code: 'authorization_pending' } }
      pairs.delete(code)
      const tokens = issue()
      if (slot) receipts.set(slot, tokens)
      return { status: 200, body: tokens }
    }
    if (path === '/v1/device/token/refresh') {
      if (!refresh || body.refresh_token !== refresh) refuse(401, 'Refresh expired')
      return { status: 200, body: issue() }
    }
    if (path.startsWith('/v1/operations/')) {
      bearer(request)
      const outcome = invoke(request, path, body, seen)
      seen.outcome = String((outcome as { status?: unknown }).status)
      return { status: 200, body: outcome }
    }
    return refuse(404, 'Not found')
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const path = (request.url ?? '/').split('?')[0]
    const seen: DoubleRequest = { method: request.method ?? 'GET', path, status: 500 }
    let reply: Answer
    try {
      reply = await answer(request, path, seen)
    } catch (error) {
      reply =
        error instanceof Refused
          ? {
              status: error.status,
              body: { detail: error.message, ...(error.mine ? { public: true } : {}) },
            }
          : { status: 500, body: { detail: 'Internal service error' } }
    }
    seen.status = reply.status
    requests.push(seen)
    response.writeHead(reply.status, {
      'OpenPassword-Protocol-Version': '1',
      'Cache-Control': 'no-store',
      ...(reply.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    })
    response.end(reply.body === undefined ? undefined : JSON.stringify(reply.body))
  }

  const server = createServer((request, response) => void handle(request, response))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('The double did not listen')
  origin = 'http://127.0.0.1:' + address.port

  const settle = (execution_id: string, state: 'approved' | 'denied') => {
    const run = [...runs.values()].find(
      (value) => value.id === execution_id && value.state === 'pending',
    )
    if (!run) throw Error('No pending execution with that id')
    run.state = state
  }
  return {
    origin,
    requests: requests as readonly DoubleRequest[],
    approvePairing(user_code: string) {
      const pair = [...pairs.values()].find((value) => value.user_code === user_code)
      if (!pair) throw Error('No pairing with that code')
      pair.approved = true
    },
    approve: (execution_id: string) => settle(execution_id, 'approved'),
    deny: (execution_id: string) => settle(execution_id, 'denied'),
    pause(value: boolean) {
      paused = value
    },
    /** Change the connection's revision, as re-entering its credential would. */
    revise() {
      revision++
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}
