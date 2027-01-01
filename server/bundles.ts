// Grant bundles: an enrolled host prepares many exact grant requests, and the owner reads and approves them in one
// step. What the owner is told comes from the stored bytes, whose SHA-256 the approval sends back. Approval creates
// every grant through the same checks as a single one, in one transaction, or creates nothing.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { tariff } from './billing.ts'
import { modelLease } from './models.ts'
import { Refusal } from './refusal.ts'
import { digest, opaque } from './store.ts'
import { name } from '../packages/schemas/index.ts'

export const bundleLimits = { open: 3, lines: 100, lifetimeMs: 24 * 3600000, bytes: 262144 }

// Words a person reads before approving. Control, formatting and line-breaking characters are refused, since they can
// make one value look like another.
const shown = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u)
// A usage mapping changes how a charge is counted and cannot be put in plain words, so a bundle takes none.
const bundleTariff = tariff
  .refine((t) => t.mapping === undefined, {
    path: ['mapping'],
    message: 'A bundle line takes no usage mapping',
  })
  .refine((t) => t.source.length <= 500, { path: ['source'], message: 'Price source is too long' })
// Every value a single grant takes, except how it is delivered. A model line states its spending limit and prices.
const bundleLine = z
  .object({
    label: shown(200),
    provider: shown(200),
    operations: z
      .array(name)
      .min(1)
      .max(100)
      .refine((ops) => new Set(ops).size === ops.length, 'An action is listed twice'),
    hours: z.number().int().min(1).max(720),
    model_lease: modelLease
      .extend({ model: shown(200), tariff: bundleTariff })
      .strict()
      // On unless the line says otherwise, and written into the stored request either way. Embeddings have no reply
      // length.
      .transform((lease) => ({
        ...lease,
        add_missing_limit: lease.add_missing_limit ?? lease.tariff.kind !== 'embedding',
      }))
      .optional(),
    draft_limit: z.number().int().min(1).max(100).optional(),
  })
  .strict()
  // A standing allowance for revealing a key is the owner's own decision, made on the grant: a bundle line asked for
  // by an agent may not carry one, so the page that shows the line never has to explain it away.
  .refine((line) => !(line.draft_limit && line.operations.includes('stored_secret.reveal')), {
    path: ['draft_limit'],
    message: 'A reveal cannot carry a daily allowance in a bundle line; the owner sets one on the access itself',
  })
export const bundleRequest = z
  .object({
    name: shown(100),
    note: shown(500).optional(),
    lines: z.array(bundleLine).min(1).max(bundleLimits.lines),
  })
  .strict()
const approval = z
  .object({
    shown_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    connections: z.record(name, name),
  })
  .strict()
const nothing = z.object({}).strict()

export type BundleLine = z.infer<typeof bundleLine>
import type { BundleLine as DeclaredLine, BundleView, BundleState, BundleAccount, Manifest } from '../contracts/console/bundle.ts'
export type { BundleView, BundleState, BundleAccount, Manifest } from '../contracts/console/bundle.ts'
// Both sides must remain assignable when the Zod output changes.
type Assert<T extends true> = T
type CheckLine = Assert<[BundleLine, DeclaredLine] extends [DeclaredLine, BundleLine] ? true : false>

type Row = Record<string, unknown>
type Principal = { tenant: string; role: string }
type Terms = Omit<BundleLine, 'provider'> & { provider: string; connection_id: string }

export function bundles<S extends Principal>(
  api: FastifyInstance,
  db: DatabaseSync,
  broker: {
    origin: string
    canonical: (value: unknown) => string
    host: (r: FastifyRequest) => Row | undefined
    session: (r: FastifyRequest) => S
    actor: (id: string) => void
    event: (tenant: string, action: string, subject: string) => void
    tx: <T>(fn: () => T) => T
    providerName: (provider: string) => string | undefined
    // The checks that need no service account.
    checkTerms: (provider: string, line: BundleLine) => void
    accounts: (s: S, provider: string) => BundleAccount[]
    createGrant: (s: S, terms: Terms) => { id: string }
    bindHost: (tenant: string, grant: string, request: string, bundle: string) => void
  },
) {
  db.exec(`CREATE TABLE IF NOT EXISTS grant_bundles(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,host TEXT NOT NULL,manifest TEXT NOT NULL,expires INTEGER NOT NULL,state TEXT NOT NULL,decided INTEGER);
    CREATE INDEX IF NOT EXISTS bundles_host ON grant_bundles(host,state);
    CREATE TABLE IF NOT EXISTS bundle_lines(pair TEXT PRIMARY KEY,bundle TEXT NOT NULL,line INTEGER NOT NULL,grant_id TEXT);
    CREATE INDEX IF NOT EXISTS bundle_lines_bundle ON bundle_lines(bundle,line);`)
  const { event, tx } = broker
  function fail(status: number, message: string): never {
    throw new Refusal(status, message)
  }
  // A refusal names the line it came from.
  function onLine<T>(line: number, label: string, fn: () => T) {
    try {
      return fn()
    } catch (e) {
      if (e instanceof Refusal)
        throw new Refusal(e.statusCode, 'Line ' + line + ' (' + label + '): ' + e.message)
      throw e
    }
  }
  const stateOf = (row: Row) =>
    (row.state === 'open' && Number(row.expires) <= Date.now() ? 'expired' : row.state) as BundleState
  const hostActive = (tenant: string, host: string) =>
    !!db.prepare('SELECT 1 FROM cli_hosts WHERE id=? AND tenant=? AND revoked=0').get(host, tenant)
  const manifestOf = (row: Row) => JSON.parse(String(row.manifest)) as Manifest
  function owner(r: FastifyRequest) {
    const s = broker.session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    return s
  }
  function find(r: FastifyRequest, tenant: string) {
    const { id } = r.params as { id: string }
    return (
      db.prepare('SELECT * FROM grant_bundles WHERE id=? AND tenant=?').get(id, tenant) ??
      fail(404, 'This request is not in this workspace')
    )
  }
  function open(row: Row) {
    const state = stateOf(row)
    if (state === 'expired') fail(409, 'This request has expired')
    if (state !== 'open') fail(409, 'This request has already been decided')
  }
  const decide = (id: string, state: BundleState) =>
    db.prepare('UPDATE grant_bundles SET state=?,decided=? WHERE id=?').run(state, Date.now(), id)
  const dropRequests = (id: string) =>
    db.prepare('DELETE FROM pairs WHERE id IN (SELECT pair FROM bundle_lines WHERE bundle=?)').run(id)

  // Only an enrolled host asks: no console session and no anonymous caller can create a bundle.
  api.post('/v1/bundles', { bodyLimit: bundleLimits.bytes }, async (r) => {
    const host = broker.host(r) ?? fail(403, 'Approved host required')
    const parsed = bundleRequest.safeParse(r.body)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      fail(422, 'Invalid bundle at ' + (issue.path.join('.') || 'the top level') + ': ' + issue.message)
    }
    const request = parsed.data
    for (const [index, line] of request.lines.entries())
      onLine(index + 1, line.label, () => {
        if (broker.providerName(line.provider) === undefined) fail(422, 'Unknown provider')
        broker.checkTerms(line.provider, line)
      })
    const tenant = String(host.tenant),
      hostId = String(host.id),
      id = randomUUID()
    broker.actor(hostId)
    return tx(() => {
      const created = Date.now(),
        expires = created + bundleLimits.lifetimeMs
      const waiting = db
        .prepare("SELECT count(*) AS n FROM grant_bundles WHERE host=? AND state='open' AND expires>?")
        .get(hostId, created)
      if (Number(waiting?.n) >= bundleLimits.open)
        fail(409, 'This host already has ' + bundleLimits.open + ' requests waiting for the owner')
      // Each line carries its own pairing request, which lives as long as the bundle and gives nothing until approval.
      const lines = request.lines.map((line, index) => {
        const pair = randomUUID(),
          code = opaque()
        db.prepare('INSERT INTO pairs VALUES(?,?,?,?,?,NULL)').run(
          pair,
          digest(code),
          digest(opaque()),
          line.label,
          expires,
        )
        db.prepare('INSERT INTO host_pairs VALUES(?,?)').run(pair, hostId)
        db.prepare('INSERT INTO bundle_lines VALUES(?,?,?,NULL)').run(pair, id, index + 1)
        return { ...line, line: index + 1, pairing_id: pair, code }
      })
      const manifest: Manifest = {
        format: 'openpassword.bundle.1',
        bundle_id: id,
        workspace: tenant,
        host: { id: hostId, label: String(host.label) },
        name: request.name,
        ...(request.note ? { note: request.note } : {}),
        created_at: new Date(created).toISOString(),
        expires_at: new Date(expires).toISOString(),
        lines: lines.map(({ code, ...line }) => line),
      }
      const bytes = broker.canonical(manifest)
      db.prepare("INSERT INTO grant_bundles VALUES(?,?,?,?,?,'open',NULL)").run(
        id,
        tenant,
        hostId,
        bytes,
        expires,
      )
      event(tenant, 'Bundle requested', id)
      return {
        bundle_id: id,
        url: broker.origin + '/bundles/' + id,
        sha256: digest(bytes),
        expires_at: manifest.expires_at,
        interval_seconds: 5,
        lines: lines.map((l) => ({
          line: l.line,
          label: l.label,
          pairing_id: l.pairing_id,
          device_code: l.code,
        })),
      }
    })
  })

  api.get('/admin/bundles/:id', async (r): Promise<BundleView> => {
    const s = owner(r),
      row = find(r, s.tenant),
      manifest = manifestOf(row)
    const grants = db
      .prepare(
        `SELECT l.line,g.id,g.active,g.expires,c.label AS account,
          EXISTS(SELECT 1 FROM events e WHERE e.tenant=g.tenant AND e.subject=g.id AND e.action='CLI connected') AS collected
         FROM bundle_lines l JOIN grants g ON g.id=l.grant_id JOIN connections c ON c.id=g.connection_id
         WHERE l.bundle=? ORDER BY l.line`,
      )
      .all(String(row.id))
    return {
      bundle_id: String(row.id),
      sha256: digest(String(row.manifest)),
      state: stateOf(row),
      decided_at: row.decided ? new Date(Number(row.decided)).toISOString() : null,
      host_removed: !hostActive(s.tenant, String(row.host)),
      manifest,
      providers: [...new Set(manifest.lines.map((l) => l.provider))].map((provider) => ({
        id: provider,
        name: broker.providerName(provider) ?? provider,
        accounts: broker.accounts(s, provider),
      })),
      grants: grants.map((g) => ({
        line: Number(g.line),
        grant_id: String(g.id),
        account: String(g.account),
        active: !!g.active && Number(g.expires) > Date.now(),
        expires_at: new Date(Number(g.expires)).toISOString(),
        collected: !!g.collected,
      })),
    }
  })

  // With a passkey enrolled, the approval step in front of this route binds the address and the body: one touch covers
  // exactly this hash and these service accounts.
  api.post('/admin/bundles/:id/approve', async (r) => {
    const s = owner(r),
      b = approval.parse(r.body)
    return tx(() => {
      const row = find(r, s.tenant)
      open(row)
      const id = String(row.id)
      if (digest(String(row.manifest)) !== b.shown_sha256)
        fail(409, 'This request is not the one you were shown. Reload the page')
      if (!hostActive(s.tenant, String(row.host)))
        fail(409, 'The computer that asked has been removed')
      const manifest = manifestOf(row)
      const needed = new Set(manifest.lines.map((l) => l.provider))
      if (
        Object.keys(b.connections).length !== needed.size ||
        [...needed].some((provider) => !Object.hasOwn(b.connections, provider))
      )
        fail(422, 'Choose one service account for each service in this request')
      for (const { line, pairing_id, ...terms } of manifest.lines)
        onLine(line, terms.label, () => {
          const grant = broker.createGrant(s, { ...terms, connection_id: b.connections[terms.provider] })
          broker.bindHost(s.tenant, grant.id, pairing_id, id)
          db.prepare('UPDATE bundle_lines SET grant_id=? WHERE pair=? AND bundle=?').run(
            grant.id,
            pairing_id,
            id,
          )
          event(s.tenant, 'Access granted · bundle ' + id, grant.id)
        })
      decide(id, 'approved')
      event(s.tenant, 'Bundle approved', id)
      return { state: 'approved', grants: manifest.lines.length }
    })
  })

  api.post('/admin/bundles/:id/refuse', async (r) => {
    const s = owner(r)
    nothing.parse(r.body)
    return tx(() => {
      const row = find(r, s.tenant)
      open(row)
      const id = String(row.id)
      dropRequests(id)
      decide(id, 'refused')
      event(s.tenant, 'Bundle refused', id)
      return { state: 'refused' }
    })
  })

  // Revokes every grant this bundle made that is still active, and withdraws what has not been collected.
  api.post('/admin/bundles/:id/stop', async (r) => {
    const s = owner(r)
    nothing.parse(r.body)
    return tx(() => {
      const row = find(r, s.tenant)
      if (row.state !== 'approved') fail(409, 'This request has no agent access to stop')
      const id = String(row.id)
      const active = db
        .prepare(
          'SELECT g.id FROM bundle_lines l JOIN grants g ON g.id=l.grant_id WHERE l.bundle=? AND g.tenant=? AND g.active=1 ORDER BY l.line',
        )
        .all(id, s.tenant)
      for (const g of active) {
        db.prepare('UPDATE grants SET active=0 WHERE id=?').run(String(g.id))
        event(s.tenant, 'Access revoked · bundle ' + id, String(g.id))
      }
      dropRequests(id)
      decide(id, 'stopped')
      event(s.tenant, 'Bundle stopped', id)
      return { state: 'stopped', revoked: active.length }
    })
  })
}
