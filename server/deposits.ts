// A key deposit: an enrolled host hands over one service key, sealed at once, and it becomes a connection only when
// the owner approves it with a passkey. Until then nothing can use it, and the deposit shows only a fingerprint.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Refusal } from './refusal.ts'
import { connectionInput } from '../packages/schemas/index.ts'

export const depositLimits = { open: 20, lifetimeMs: 86400000, bytes: 65536 } as const
// The services whose credential is one key a computer can hold in a file. Services that sign in through the browser
// (their credential is a token bundle the broker makes) and a separate gateway's scoped token are added in the console.
export const depositProviders: ReadonlySet<string> = new Set([
  'google_gemini',
  'openai',
  'openrouter',
  'moonshot',
  'nebius',
  'kit',
  'loops',
  'hubspot',
  'telegram',
  'twilio',
  'github_read',
  'supabase',
  'supabase_data',
  'stored_secret',
])
export const depositRequest = connectionInput
  .pick({ provider: true, label: true, external_identity: true, secret: true })
  .strict()
export const depositState = z.enum(['open', 'approved', 'refused', 'expired'])
// The first 16 hex characters of the key's SHA-256: enough to tell keys apart, nothing to recover one from.
export const fingerprint = (secret: string) =>
  createHash('sha256').update(secret).digest('hex').slice(0, 16)

export type DepositView = {
  id: string
  state: z.infer<typeof depositState>
  provider: string
  provider_name: string
  label: string
  external_identity: string
  fingerprint: string
  host: { id: string; label: string }
  host_removed: boolean
  created_at: string
  expires_at: string
  connection_id: string | null
}

type Row = Record<string, unknown>
type Principal = { tenant: string; role: string }

export function deposits<S extends Principal>(
  api: FastifyInstance,
  db: DatabaseSync,
  broker: {
    origin: string
    host: (r: FastifyRequest) => Row | undefined
    session: (r: FastifyRequest) => S
    actor: (id: string) => void
    event: (tenant: string, action: string, subject: string) => void
    tx: <T>(fn: () => T) => T
    seal: (value: string, id: string) => string
    open: (envelope: string, id: string) => unknown
    // False once this broker has begun handing the vault over: its timer then writes nothing.
    writable: () => boolean
    providerName: (provider: string) => string | undefined
    // The provider's own check of a key's shape, before anything is stored.
    checkSecret: (provider: string, secret: string) => void
    createConnection: (
      s: S,
      input: { provider: string; label: string; external_identity: string; secret: string },
    ) => string
  },
) {
  db.exec(`CREATE TABLE IF NOT EXISTS connection_deposits(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,host TEXT NOT NULL,provider TEXT NOT NULL,label TEXT NOT NULL,identity TEXT NOT NULL,fingerprint TEXT NOT NULL,value TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,state TEXT NOT NULL,connection TEXT,decided INTEGER);
    CREATE INDEX IF NOT EXISTS deposits_host ON connection_deposits(host,state);`)
  const { event, tx } = broker
  function fail(status: number, message: string): never {
    throw new Refusal(status, message)
  }
  const stateOf = (row: Row) =>
    (row.state === 'open' && Number(row.expires) <= Date.now()
      ? 'expired'
      : row.state) as DepositView['state']
  const hostRow = (tenant: string, host: string) =>
    db.prepare('SELECT label FROM cli_hosts WHERE id=? AND tenant=? AND revoked=0').get(host, tenant)
  // A sealed key is kept no longer than its deposit is open. The sweep runs at start, every minute while this broker
  // is the one writing, and on every read, outside any request's transaction, so a refused or failed request cannot
  // undo it. A broker handing the vault to its successor stops the timer before the vault turns read-only; the
  // successor sweeps at its own start.
  const sweep = () =>
    db
      .prepare("UPDATE connection_deposits SET value='' WHERE value<>'' AND (state<>'open' OR expires<=?)")
      .run(Date.now())
  sweep()
  const sweeper = setInterval(() => {
    if (!broker.writable()) return
    try {
      sweep()
    } catch (e) {
      console.warn('Expired key deposits were not cleared: ' + (e as Error).message)
    }
  }, 60000)
  sweeper.unref()
  api.addHook('preClose', async () => clearInterval(sweeper))
  const id = z.object({ id: z.string().uuid() })
  function owner(r: FastifyRequest) {
    const s = broker.session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    return s
  }
  function find(r: FastifyRequest, tenant: string) {
    return (
      db
        .prepare('SELECT * FROM connection_deposits WHERE id=? AND tenant=?')
        .get(id.parse(r.params).id, tenant) ?? fail(404, 'This deposit is not in this workspace')
    )
  }
  function open(row: Row) {
    const state = stateOf(row)
    if (state === 'expired') fail(409, 'This deposit has expired')
    if (state !== 'open') fail(409, 'This deposit has already been decided')
  }
  const decide = (row: Row, state: DepositView['state'], connection: string | null) =>
    db
      .prepare("UPDATE connection_deposits SET state=?,connection=?,decided=?,value='' WHERE id=?")
      .run(state, connection, Date.now(), row.id as string)
  function view(row: Row): DepositView {
    const host = hostRow(String(row.tenant), String(row.host))
    return {
      id: String(row.id),
      state: stateOf(row),
      provider: String(row.provider),
      provider_name: broker.providerName(String(row.provider)) ?? String(row.provider),
      label: String(row.label),
      external_identity: String(row.identity),
      fingerprint: String(row.fingerprint),
      host: { id: String(row.host), label: host ? String(host.label) : '' },
      host_removed: !host,
      created_at: new Date(Number(row.created)).toISOString(),
      expires_at: new Date(Number(row.expires)).toISOString(),
      connection_id: row.connection ? String(row.connection) : null,
    }
  }

  // Only an enrolled host deposits: no console session and no anonymous caller can.
  api.post('/v1/connections/deposits', { bodyLimit: depositLimits.bytes }, async (r) => {
    const host = broker.host(r) ?? fail(403, 'Approved host required')
    const parsed = depositRequest.safeParse(r.body)
    if (!parsed.success) fail(422, 'Invalid deposit: ' + parsed.error.issues[0].path.join('.'))
    const d = parsed.data
    if (broker.providerName(d.provider) === undefined) fail(422, 'Unknown provider')
    if (!depositProviders.has(d.provider))
      fail(422, 'This service is not added by deposit: add it from the console')
    try {
      broker.checkSecret(d.provider, d.secret)
    } catch (e) {
      if (e instanceof Refusal) throw e
      fail(422, 'The key does not have the shape this service uses')
    }
    const tenant = String(host.tenant),
      hostId = String(host.id),
      print = fingerprint(d.secret)
    broker.actor(hostId)
    sweep()
    return tx(() => {
      const created = Date.now()
      // The same key for the same service from the same host is one deposit, however often it is sent.
      const same = db
        .prepare(
          "SELECT * FROM connection_deposits WHERE tenant=? AND host=? AND provider=? AND fingerprint=? AND state='open' AND expires>?",
        )
        .get(tenant, hostId, d.provider, print, created)
      if (same) {
        // A different name for the same key would be dropped silently if the waiting deposit were answered.
        if (same.label !== d.label || same.identity !== d.external_identity)
          fail(409, 'This key is already waiting under another account name or ID: refuse that deposit first')
        return { ...view(same), url: broker.origin + '/deposits/' + String(same.id) }
      }
      const waiting = db
        .prepare("SELECT count(*) AS n FROM connection_deposits WHERE host=? AND state='open' AND expires>?")
        .get(hostId, created)
      if (Number(waiting?.n) >= depositLimits.open)
        fail(409, 'This host already has ' + depositLimits.open + ' deposits waiting for the owner')
      const deposit = randomUUID()
      db.prepare(
        "INSERT INTO connection_deposits VALUES(?,?,?,?,?,?,?,?,?,?,'open',NULL,NULL)",
      ).run(
        deposit,
        tenant,
        hostId,
        d.provider,
        d.label,
        d.external_identity,
        print,
        broker.seal(d.secret, 'deposit/' + deposit),
        created,
        created + depositLimits.lifetimeMs,
      )
      event(tenant, 'Key deposited', deposit)
      const row = db.prepare('SELECT * FROM connection_deposits WHERE id=?').get(deposit)!
      return { ...view(row), url: broker.origin + '/deposits/' + deposit }
    })
  })

  // The depositing host reads where its deposit stands, and nothing else.
  api.get('/v1/connections/deposits/:id', async (r) => {
    const host = broker.host(r) ?? fail(403, 'Approved host required')
    sweep()
    const row =
      db
        .prepare('SELECT * FROM connection_deposits WHERE id=? AND host=?')
        .get(id.parse(r.params).id, String(host.id)) ?? fail(404, 'Deposit unavailable')
    const v = view(row)
    return { id: v.id, state: v.state, fingerprint: v.fingerprint, connection_id: v.connection_id }
  })

  api.get('/admin/deposits/:id', async (r) => {
    const s = owner(r)
    sweep()
    return view(find(r, s.tenant))
  })

  api.post('/admin/deposits/:id/approve', async (r) => {
    const s = owner(r),
      b = z.object({ shown_fingerprint: z.string().regex(/^[0-9a-f]{16}$/) }).strict().parse(r.body)
    sweep()
    return tx(() => {
      const row = find(r, s.tenant)
      open(row)
      if (row.fingerprint !== b.shown_fingerprint)
        fail(409, 'This deposit is not the one you were shown. Reload the page')
      if (!hostRow(s.tenant, String(row.host))) fail(409, 'The computer that deposited it has been removed')
      const secret = broker.open(String(row.value), 'deposit/' + String(row.id))
      if (typeof secret !== 'string' || fingerprint(secret) !== row.fingerprint)
        fail(409, 'The deposited key is no longer available')
      const connection = broker.createConnection(s, {
        provider: String(row.provider),
        label: String(row.label),
        external_identity: String(row.identity),
        secret,
      })
      decide(row, 'approved', connection)
      event(s.tenant, 'Connection added from a key deposit', connection)
      return { state: 'approved', connection_id: connection }
    })
  })

  api.post('/admin/deposits/:id/refuse', async (r) => {
    const s = owner(r)
    z.object({}).strict().parse(r.body ?? {})
    return tx(() => {
      const row = find(r, s.tenant)
      open(row)
      decide(row, 'refused', null)
      event(s.tenant, 'Key deposit refused', String(row.id))
      return { state: 'refused' }
    })
  })

  return {
    // Ends the timer, with the other writers, when this broker stops accepting work for a handover.
    stop: () => clearInterval(sweeper),
    // The deposits waiting for this owner, newest last, for the Approvals list.
    waiting: (tenant: string) => {
      sweep()
      return db
        .prepare(
          "SELECT * FROM connection_deposits WHERE tenant=? AND state='open' AND expires>? ORDER BY created",
        )
        .all(tenant, Date.now())
        .map(view)
    },
  }
}
