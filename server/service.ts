import { admissionWriter } from './admission.ts'
import { engines, claimEngineOwner } from './engines.ts'
import { itemFields, categories, fields as fieldsSchema, tags as tagsSchema, type Category } from './item-fields.ts'
import { updates } from './updates.ts'
import { httpApiCalls } from './http-api-calls.ts'
import { httpApis } from './http-api.ts'
import { messagesToChat, chatToMessage, chatToMessageStream } from './messages.ts'
import { heldClose } from './held-close.ts'
import { handover, HandoverError, type Settlement } from './handover.ts'
import { releasing, refuseUpdating, interrupted, type HandoverOptions, type Release } from './release.ts'
import { consoleWrites } from './console-writes.ts'
import { Refusal } from './refusal.ts'
import { isIP } from 'node:net'
import { httpContract } from './http-contract.ts'
import { canonical, requestHash } from './request-digest.ts'
import { approvalLines } from './approvals.ts'
import { hasNonFinite } from './finite.ts'
import { personalVault } from './personal-vault.ts'
import { sshBroker } from './ssh-broker.ts'
import { hostRequestMs, hosts } from './hosts.ts'
import { connectionMove } from './connection-move.ts'
import { bundles } from './bundles.ts'
import { deposits } from './deposits.ts'
import { secretAccess } from './secret-access.ts'
import { exactText, withMember } from './exact-body.ts'
import releasePackage from '../package.json' with { type: 'json' }
import { releaseHeader, releaseIdentity } from './release-identity.ts'
import { activity } from './activity.ts'
import { activityFeed, type Waiting } from './activity-feed.ts'
import { recordSignIn } from './passkeys.ts'
import { consoleAuth } from './console-auth.ts'
import { googleOwner, type GoogleOwnerSettings } from './google-owner.ts'
import { issueFiles, uploadFolder, bundleOperation } from './issue-files.ts'
import {
  geminiReferences,
  referenceBytesMax,
  type ResolvedReference,
} from './gemini-references.ts'
import { templatePlan, writeTemplate } from './template.ts'
import { templateOps } from './template-preview.ts'
import { approvalSnapshot, snapshotDigest } from './snapshot.ts'
import { inbound } from './inbound.ts'
import { batchView } from './batch-view.ts'
import { loopsPacer } from './loops-pacing.ts'
import { billing, StreamUsage } from './billing.ts'
import { keymaster } from './keymaster.ts'
import { delegation } from './delegation.ts'
import { oidc } from './oidc.ts'
import { oidcPairing } from './oidc-pairing.ts'
import { scopedToken } from './provider-auth.ts'
import { consumption } from './consumption.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { intakeKeys, envelope } from './intake.ts'
import { batches } from './batches.ts'
import { sourceOperation, readSource, ReadFailure } from './read-source.ts'
import { project } from './projections.ts'
import { uploadRequest } from './youtube.ts'
import { gmailPage, GmailError } from './gmail.ts'
import {
  linkedinCommentary,
  linkedinCommentaryProblem,
  linkedinCreation,
  linkedinLiteralFormat,
} from './linkedin.ts'
import { Readable } from 'node:stream'
import {
  modelLease,
  chat,
  reasoningProviders,
  completionLimitProviders,
  embeddings,
  embeddingModels,
  embeddingProviders,
  embeddingLimits,
  chatLimits,
  vector,
} from './models.ts'
import { authorize, exchange, oauthConfig, notionAuthorize, notionToken } from './oauth.ts'
import Fastify, { type FastifyRequest } from 'fastify'
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import {
  buildRequest,
  geminiEditCheck,
  hiddenCharacters,
  providers as builtins,
  sheetsResult,
  callPolicy,
  opaqueWrite,
  secretCallOperation,
  secretRevealOperation,
  secretCallPreview,
  secretCallResponseHeaders,
  type CallPolicy,
} from '../packages/connectors/index.ts'
import {
  ConnectorReadError,
  telegramRead,
  telegramReadPlan,
  twilioReads,
  twilioReadPlan,
} from '../packages/connectors/connector-reads.ts'
import {
  ConnectorSendRefusal,
  ConnectorSendUnknown,
  twilioTemplatePlan,
  twilioTemplateSend,
} from '../packages/connectors/connector-sends.ts'
import { connectionInput, invocation, name } from '../packages/schemas/index.ts'
import { store, digest, opaque } from './store.ts'
import { lookup as dnsLookup } from 'node:dns/promises'
import {
  DestinationRefused,
  pinnedFetch,
  privateAddress,
  privateHosts,
  vetDestination,
  type Lookup,
} from './egress.ts'
import { remoteMcp } from './remote-mcp.ts'
import { readBuild } from './build-info.ts'

const fail = (statusCode: number, message: string): never => {
  throw new Refusal(statusCode, message)
}
// What one workspace may keep in artifacts that have not yet expired, in sealed bytes.
const ARTIFACT_BYTES_MAX = 256 * 1048576
class ArtifactFull extends Error {}
class ConnectionChanged extends Error {}
// The provider answered with a refusal or a failure. Its own text never goes further, since it can repeat part of a key
// or of the request: only names on this list do, and anything else is told by the status alone.
const providerNames: ReadonlySet<string> = new Set([
  // Google APIs: the `status` of an error.
  'INVALID_ARGUMENT',
  'FAILED_PRECONDITION',
  'UNAUTHENTICATED',
  'PERMISSION_DENIED',
  'NOT_FOUND',
  'RESOURCE_EXHAUSTED',
  'INTERNAL',
  'UNAVAILABLE',
  'DEADLINE_EXCEEDED',
  // OpenAI-compatible APIs: the `type` and `code` of an error.
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'rate_limit_error',
  'server_error',
  'api_error',
  'overloaded_error',
  'insufficient_quota',
  'invalid_api_key',
  'model_not_found',
  'rate_limit_exceeded',
  'context_length_exceeded',
  'billing_hard_limit_reached',
  'content_policy_violation',
])
class ProviderAnswer extends Error {
  constructor(
    readonly status: number,
    readonly names: { provider_code?: string; provider_type?: string },
  ) {
    super('Provider refused')
  }
}
async function providerAnswer(response: Response) {
  const names: { provider_code?: string; provider_type?: string } = {}
  try {
    const reader = response.body?.getReader(),
      chunks: Buffer[] = []
    let size = 0
    while (reader && size <= 65536) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      chunks.push(Buffer.from(part.value))
    }
    await reader?.cancel()
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const error = typeof body?.error === 'object' && body.error ? body.error : body
    const known = (v: unknown) => (typeof v === 'string' && providerNames.has(v) ? v : undefined)
    const code = known(error?.code),
      type = known(error?.status) ?? known(error?.type)
    if (code) names.provider_code = code
    if (type) names.provider_type = type
  } catch {
    // No readable error body: the status says what there is to say.
  }
  return new ProviderAnswer(response.status, names)
}
// What the caller is told about a call that failed for a reason on the provider's side.
function providerFailure(e: unknown) {
  if (e instanceof ProviderAnswer)
    return {
      code: 'REQUEST_REFUSED',
      message: e.status >= 500 ? 'provider_error' : 'provider_rejected',
      http_status: e.status,
      ...e.names,
    }
  if (e instanceof Error && e.name === 'TimeoutError') return { code: 'REQUEST_REFUSED', message: 'provider_timeout' }
  if (e instanceof TypeError && e.message === 'fetch failed')
    return { code: 'REQUEST_REFUSED', message: 'provider_unreachable' }
  return { code: 'REQUEST_REFUSED', message: 'provider_unavailable' }
}
// A call stopped before anything was handed to the transport.
class Unsent extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}
const now = () => Date.now(),
  iso = (n: number) => new Date(n).toISOString()
type Row = Record<string, any>
function connectorRevision(provider: string, op: string) {
  if (op === telegramRead) return 'telegram.bot@1'
  if (twilioReads.some((read) => read === op)) return 'twilio.whatsapp@1'
  if (sourceOperation(op)) return provider + '.sources@1'
  if (provider === 'google_sheets') return 'google.sheets@1'
  if (['google.gmail.messages.read_page', 'google.gmail.labels.list'].includes(op))
    return 'google.gmail.newsroom@1'
  if (op.startsWith('hubspot.newsletter.') || op === bundleOperation) return 'hubspot.newsroom@5'
  if (op.startsWith('kit.newsletter.') || op === 'kit.subscribers.read_page')
    return 'kit.newsroom@3'
  if (op.startsWith('loops.newsletter.') || op.startsWith('loops.contacts.'))
    return 'loops.newsroom@2'
  if (op === 'bluesky.post.create') return 'bluesky.post@1'
  if (op.startsWith('threads.container.')) return 'threads.post@1'
  if (op.startsWith('revolut.business.')) return 'revolut-business-read@1'
  if (op.endsWith('.upload_session.create')) return 'google.youtube@1'
  return '1'
}
// OPENPASSWORD_TRUST_PROXY: comma-separated IP addresses or CIDR ranges of reverse proxies whose X-Forwarded-For is
// believed (for example 127.0.0.1). Unset means no proxy is trusted. Wildcards, hop counts and any range that
// would trust the whole internet are refused, so a typo cannot let a client choose its own address.
// Agent access requests: one from an enrolled computer lasts a day, and each computer has at most this many waiting.
export const pairLimits = { hostLifetimeMs: 24 * 3600000, codeLifetimeMs: 600000, hostWaiting: 10 }

export function trustedProxies(value: string | undefined) {
  if (value === undefined || value.trim() === '') return undefined
  const list = value.split(',').map((x) => x.trim())
  for (const entry of list) {
    const [addr, bits, ...rest] = entry.split('/')
    const family = isIP(addr)
    const limit = family === 4 ? 32 : 128
    if (
      !family ||
      rest.length ||
      (bits !== undefined && (!/^[0-9]{1,3}$/.test(bits) || Number(bits) > limit)) ||
      (bits !== undefined && Number(bits) < 8)
    )
      throw Error(
        'OPENPASSWORD_TRUST_PROXY must list proxy IP addresses or CIDR ranges of at least 8 bits',
      )
  }
  return list
}
export function grantRate(value: string | undefined) {
  if (value === undefined) return 600
  if (!/^[0-9]{1,9}$/.test(value.trim()) || value !== value.trim())
    throw Error(
      'OPENPASSWORD_GRANT_RATE must be a whole number of requests per minute (0 disables it)',
    )
  const rate = Number(value)
  if (rate === 0)
    console.warn('OPENPASSWORD_GRANT_RATE=0: the per-grant request ceiling is disabled')
  return rate
}
// `held`: the listening socket outlives this process (see listen.ts).
export type Limits = {
  engineBin?: string
  trustProxy?: string
  grantPerMinute?: number
  // What a workspace may keep in unexpired artifacts, in bytes (a test sets it small).
  artifactBytes?: number
  held?: boolean
  handover?: HandoverOptions
  googleOwner?: GoogleOwnerSettings
  // How a stored-key call resolves its host (a test answers without DNS), and the hosts it may reach at a private
  // address (default: OPENPASSWORD_SECRET_CALL_PRIVATE_HOSTS).
  lookup?: Lookup
  secretCallPrivateHosts?: string
  connectorReadClock?: () => number
  // The clock whose UTC day a WhatsApp send cap counts (a test moves it across midnight).
  sendClock?: () => number
  // Where the installed tree's RELEASE.json is (a test points it at a fixture).
  buildRoot?: string
}
export function service(
  dir: string,
  origin = 'http://localhost:3000',
  transport: typeof fetch = fetch,
  relay = process.env.OPENPASSWORD_YOUTUBE_RELAY === '1',
  initializeHostPolicy = false,
  limits: Limits = {},
): import('fastify').FastifyInstance {
  // One broker a vault: a second one would mark the first one's live calls as lost.
  const owner = claimEngineOwner(dir)
  try {
    return createService(dir, origin, transport, relay, initializeHostPolicy, limits, owner)
  } catch (error) {
    owner.close()
    throw error
  }
}
function createService(
  dir: string,
  origin = 'http://localhost:3000',
  transport: typeof fetch = fetch,
  relay = process.env.OPENPASSWORD_YOUTUBE_RELAY === '1',
  initializeHostPolicy = false,
  limits: Limits,
  owner: ReturnType<typeof claimEngineOwner> | undefined,
): import('fastify').FastifyInstance {
  // The per-grant ceiling counts authenticated /v1 requests per grant per minute (default 600; 0 turns it off).
  // An empty or blank OPENPASSWORD_GRANT_RATE is refused: only an explicit 0 turns the ceiling off, and it says so.
  const grantPerMinute = limits.grantPerMinute ?? grantRate(process.env.OPENPASSWORD_GRANT_RATE)
  if (!Number.isSafeInteger(grantPerMinute) || grantPerMinute < 0)
    throw Error(
      'OPENPASSWORD_GRANT_RATE must be a whole number of requests per minute (0 disables it)',
    )
  const proxies = trustedProxies(limits.trustProxy ?? process.env.OPENPASSWORD_TRUST_PROXY)
  const egressHosts = privateHosts(
    limits.secretCallPrivateHosts ?? process.env.OPENPASSWORD_SECRET_CALL_PRIVATE_HOSTS,
  )
  const resolveHost: Lookup = limits.lookup ?? ((host) => dnsLookup(host, { all: true }))
  const web = new URL(origin)
  if (
    web.origin !== origin ||
    !(
      web.protocol === 'https:' ||
      (web.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(web.hostname))
    )
  )
    throw Error('Set OPENPASSWORD_WEB_ORIGIN to the HTTPS console origin or a loopback HTTP origin')
  const remote = process.env.OPENPASSWORD_MODEL_CUSTODIAN_ORIGIN
  const providers = { ...builtins }
  if (remote) {
    const url = new URL(remote)
    if (url.protocol !== 'https:' || url.origin !== remote || remote === origin)
      throw Error('Use a distinct HTTPS origin for the model custodian')
  }
  // Checked before the vault is opened: an unsound sign-in setting changes nothing.
  const deploymentGoogle = googleOwner(
    limits.googleOwner ?? {
      clientFile: process.env.OPENPASSWORD_SIGNIN_GOOGLE_CLIENT_FILE,
      email: process.env.OPENPASSWORD_OWNER_GOOGLE_EMAIL,
    },
    process.env.CREDENTIALS_DIRECTORY,
  )
  const api = Fastify({
    bodyLimit: 65536,
    routerOptions: { maxParamLength: 200 },
    // With a held socket the next broker takes new connections, so a request that still reaches this one is answered.
    ...(limits.held ? { return503OnClosing: false } : {}),
    ...(proxies ? { trustProxy: proxies } : {}),
  })
  const identity = releaseIdentity()
  // First, and on the raw response, so refusals and streamed answers carry it too.
  api.addHook('onRequest', async (_r, reply) => {
    if (identity) reply.raw.setHeader(releaseHeader, identity)
  })
  const update = releasing(api)
  const closer = limits.held ? heldClose(api) : undefined
  const { db, admin, seal, open } = store(dir)
  const files = limits.handover ? handover(limits.handover.dir, dir) : undefined
  db.exec(
    'CREATE TABLE IF NOT EXISTS model_custodians(connection TEXT PRIMARY KEY, origin TEXT NOT NULL)',
  )
  if (remote || db.prepare('SELECT 1 FROM model_custodians LIMIT 1').get()) {
    providers.remote_gateway = {
      name: 'Separate OpenPassword gateway (scoped access token)',
      group: 'Model providers',
      origin: remote ? remote + '/v1' : '',
      actions: [
        {
          id: 'remote_gateway.chat',
          method: 'POST',
          path: '/chat/completions',
          query: [],
          body: [],
          required: [],
        },
      ],
    }
  }
  db.exec(
    'CREATE TABLE IF NOT EXISTS loops_created(conn TEXT,revision INTEGER,kind TEXT,remote TEXT,child TEXT,until INTEGER,PRIMARY KEY(conn,revision,kind,remote));',
  )
  db.exec(
    'CREATE TABLE IF NOT EXISTS threads_publications(creation TEXT PRIMARY KEY,execution TEXT NOT NULL)',
  )
  const usageLedger = consumption(db, transport, () => update.phase() !== 'released')
  const send = usageLedger.send
  api.addHook('onRequest', (_r, _reply, next) => usageLedger.scope(next))
  function attribute(g: Row, c: Row, operation: string, execution?: string, model?: string) {
    usageLedger.attribute({
      tenant: g.tenant,
      conn: c.id,
      label: c.label,
      provider: c.provider,
      revision: c.revision,
      grantId: g.id,
      agentLabel: g.label,
      profile: get('SELECT profile FROM grant_issuers WHERE grant_id=?', g.id)?.profile ?? 'owner',
      operation,
      execution,
      model,
    })
  }
  api.get('/admin/consumption', async (r) => {
    const s = session(r)
    return usageLedger.report(s.tenant, profileId(s), s.role === 'owner', r.query)
  })
  const issues = issueFiles(db, seal, open)
  const meter = billing(db)
  db.exec('CREATE TABLE IF NOT EXISTS model_adjustments(execution TEXT PRIMARY KEY,evidence TEXT,at INTEGER)')
  // A charge left reserved by a broker that stopped is held. One that a released broker is still finishing is not.
  db.prepare(
    "UPDATE model_charges SET state='held' WHERE state='reserved' AND execution NOT IN (SELECT value FROM json_each(?))",
  ).run(JSON.stringify([...(files?.expected() ?? [])]))
  const pacedLoops = loopsPacer(send)
  const batch = batches(db, origin, pacedLoops, seal)
  const get = (sql: string, ...p: (string | number)[]) =>
    db.prepare(sql).get(...p) as Row | undefined
  const all = (sql: string, ...p: (string | number)[]) => db.prepare(sql).all(...p) as Row[]
  const run = (sql: string, ...p: (string | number | null)[]) => db.prepare(sql).run(...p)
  if (!all('PRAGMA table_info(events)').some((x) => x.name === 'actor'))
    db.exec("ALTER TABLE events ADD COLUMN actor TEXT NOT NULL DEFAULT 'system'")
  const auditContext = new AsyncLocalStorage<{ actor: string }>()
  api.addHook('onRequest', (_r, _reply, next) => auditContext.run({ actor: 'system' }, next))
  const actor = (id: string) => {
    const current = auditContext.getStore()
    if (current) current.actor = id
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS cli_connected ON events(tenant,subject,at) WHERE action='CLI connected'",
  )
  const feed = activity(db, !!limits.engineBin)
  let infrastructure: ReturnType<typeof engines> | undefined
  let draining = false
  let inFlight = 0
  let endActivityStreams = () => {}
  api.decorate('beginDrain', () => {
    draining = true
    feed.wakeAll()
    endActivityStreams()
  })
  const build = readBuild(limits.buildRoot)
  api.addHook('onRequest', async (r, reply) => {
    if (r.url.split('?')[0] === '/health') return
    // Nothing new is admitted once a release is asked for: it could still be running when the database turns read-only.
    if (update.phase() !== 'serving') return refuseUpdating(reply, 'broker_updating')
    update.track(r, reply)
    if (draining)
      return reply
        .code(503)
        .header('Retry-After', '1')
        .header('OpenPassword-Protocol-Version', '1')
        .send({ detail: 'Broker is updating', public: true })
    inFlight++
    const finish = () => {
      reply.raw.off('close', finish)
      reply.raw.off('finish', finish)
      inFlight--
    }
    reply.raw.once('finish', finish)
    reply.raw.once('close', finish)
  })
  const event = (t: string, action: string, id: string) => {
    const by = auditContext.getStore()?.actor || 'system'
    run(
      'INSERT INTO events(tenant,action,subject,at,actor) VALUES(?,?,?,?,?)',
      t,
      action,
      id,
      now(),
      by,
    )
    if (!limits.engineBin) queueMicrotask(() => feed.signal(t, by))
  }
  function tx<T>(fn: () => T) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      db.exec('COMMIT')
      return value
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS members(id TEXT PRIMARY KEY,tenant TEXT,label TEXT,role TEXT,token TEXT UNIQUE,active INTEGER);
    CREATE TABLE IF NOT EXISTS session_members(session TEXT PRIMARY KEY,member TEXT);
    CREATE TABLE IF NOT EXISTS operation_stops(tenant TEXT,op TEXT,PRIMARY KEY(tenant,op));
    CREATE TABLE IF NOT EXISTS provider_stops(tenant TEXT,provider TEXT,PRIMARY KEY(tenant,provider));
    CREATE TABLE IF NOT EXISTS stops(tenant TEXT PRIMARY KEY,paused INTEGER)`)
  function session(r: FastifyRequest) {
    const cookie = (r.headers.cookie || '')
      .split(/;\s*/)
      .find((x) => x.startsWith('op_session='))
      ?.slice(11)
    const s =
      get('SELECT * FROM sessions WHERE token=? AND expires>?', digest(cookie || ''), now()) ??
      fail(401, 'Unlock your workspace')
    const member = get(
      'SELECT m.* FROM members m JOIN session_members sm ON m.id=sm.member WHERE sm.session=?',
      s.token,
    )
    if (member && (!member.active || member.tenant !== s.tenant)) fail(401, 'Membership revoked')
    if (
      member?.role === 'viewer' &&
      r.method !== 'GET' &&
      !['/admin/logout', '/delegate/confirm', '/oidc/confirm'].includes(r.url) &&
      !/^\/admin\/(intake|connections(?:\/[^/?]+(?:\/(?:label|sharing|rotate|oauth-refresh|oauth-reconnect|call-policy|reveal))?)?|grants(?:\/[^/?]+)?|approvals\/[^/?]+|oauth\/(google|notion))$/.test(
        r.url,
      ) &&
      !r.url.startsWith('/profile/') &&
      !/^\/auth\/(apple|github|google)\/(start|callback)(\?|$)/.test(r.url)
    )
      fail(403, 'Workspace editor required')
    actor(member?.id || 'owner')
    return {
      ...s,
      tenant: s.tenant,
      token: s.token,
      role: member?.role || 'owner',
      member: member?.id || null,
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS credential_ownership(conn TEXT PRIMARY KEY,owner TEXT NOT NULL,visibility TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS credential_shares(conn TEXT,profile TEXT,PRIMARY KEY(conn,profile));
    CREATE TABLE IF NOT EXISTS grant_issuers(grant_id TEXT PRIMARY KEY,profile TEXT NOT NULL);
    INSERT OR IGNORE INTO credential_ownership SELECT id,'org','organization' FROM connections;`)
  db.exec(
    'CREATE TABLE IF NOT EXISTS credential_deadlines(conn TEXT, target TEXT, expires INTEGER NOT NULL, PRIMARY KEY(conn,target))',
  )
  const deadlineSchema = z.number().int().positive().max(8640000000000000).nullable()
  function deadline(c: string, target: string): number | null {
    return (
      get('SELECT expires FROM credential_deadlines WHERE conn=? AND target=?', c, target)
        ?.expires ?? null
    )
  }
  function setDeadline(c: string, target: string, value: number | null | undefined) {
    if (value === undefined) return
    if (value === null) run('DELETE FROM credential_deadlines WHERE conn=? AND target=?', c, target)
    else run('INSERT OR REPLACE INTO credential_deadlines VALUES(?,?,?)', c, target, value)
  }
  function accessDeadline(c: string, profile: string) {
    const a = ownership(c),
      manager = a.owner === profile || (a.owner === 'org' && profile === 'owner')
    return Math.min(
      deadline(c, 'credential') ?? Infinity,
      manager
        ? Infinity
        : (deadline(c, a.visibility === 'organization' ? 'organization' : 'user/' + profile) ??
            Infinity),
    )
  }
  type Principal = ReturnType<typeof session>
  const profileId = (s: Principal): string => s.member || 'owner'
  function ownership(c: string) {
    return (
      get('SELECT * FROM credential_ownership WHERE conn=?', c) ??
      fail(404, 'Connection unavailable')
    )
  }
  function manages(s: Principal, c: string) {
    const a = ownership(c)
    return a.owner === 'org' ? s.role === 'owner' : a.owner === profileId(s)
  }
  function available(c: string, profile: string) {
    const a = ownership(c)
    if (accessDeadline(c, profile) <= now()) return false
    if (
      a.owner !== 'org' &&
      a.owner !== 'owner' &&
      !get('SELECT id FROM members WHERE id=? AND active=1', a.owner)
    )
      return false
    return (
      a.owner === profile ||
      a.visibility === 'organization' ||
      !!get('SELECT 1 FROM credential_shares WHERE conn=? AND profile=?', c, profile)
    )
  }
  function own(r: FastifyRequest, c: string) {
    const s = session(r)
    conn(s.tenant, c)
    if (!manages(s, c)) fail(403, 'Credential owner required')
  }
  function recordOwner(s: Principal, c: string, scope?: string, expires?: number | null) {
    setDeadline(c, 'credential', expires)
    const org = (scope ?? (s.member ? 'personal' : 'organization')) === 'organization'
    if (org && s.role !== 'owner')
      fail(403, 'Only the administrator can add organization credentials')
    run(
      'INSERT INTO credential_ownership VALUES(?,?,?)',
      c,
      org ? 'org' : profileId(s),
      org ? 'organization' : 'private',
    )
  }
  function deviceIdentity(g: Row, c: Row) {
    const issuer =
      get('SELECT profile FROM grant_issuers WHERE grant_id=?', g.id)?.profile ?? 'owner'
    const owner = ownership(c.id).owner
    return issuer === owner || (owner === 'org' && issuer === 'owner') ? c.identity : c.id
  }
  function grantManager(s: Principal, g: Row) {
    return (
      manages(s, g.connection_id) ||
      (get('SELECT profile FROM grant_issuers WHERE grant_id=?', g.id)?.profile ?? 'owner') ===
        profileId(s)
    )
  }
  api.post('/admin/connections/:id/label', async (r) => {
    const { tenant } = session(r)
    const c = conn(tenant, id(r))
    own(r, c.id)
    if (!c.active) fail(409, 'Connection revoked')
    const { label } = z
      .object({
        label: z.string().refine((value) => !/\p{Cc}/u.test(value)).pipe(name),
      })
      .strict()
      .parse(r.body)
    if (label !== c.label)
      tx(() => {
        run('UPDATE connections SET label=? WHERE tenant=? AND id=?', label, tenant, c.id)
        event(tenant, 'Connection label updated', c.id)
      })
    return { ok: true }
  })
  api.post('/admin/connections/:id/sharing', async (r) => {
    const s = session(r),
      c = id(r)
    own(r, c)
    const b = z
      .object({
        label: name,
        visibility: z.enum(['private', 'specific', 'organization']),
        recipients: z.array(name).max(100),
        expires_at: deadlineSchema.optional(),
        organization_expires_at: deadlineSchema.optional(),
        recipient_expiries: z.record(name, deadlineSchema).optional(),
      })
      .parse(r.body)
    if (ownership(c).owner === 'org' && b.visibility !== 'organization')
      fail(422, 'Organization credentials are available to the whole workspace')
    return tx(() => {
      setDeadline(c, 'credential', b.expires_at)
      setDeadline(
        c,
        'organization',
        b.visibility === 'organization' ? b.organization_expires_at : null,
      )
      for (const x of all('SELECT profile FROM credential_shares WHERE conn=?', c))
        if (b.visibility !== 'specific' || !b.recipients.includes(x.profile))
          setDeadline(c, 'user/' + x.profile, null)
      run('DELETE FROM credential_shares WHERE conn=?', c)
      if (b.visibility === 'specific')
        for (const p of new Set(b.recipients)) {
          if (
            p !== 'owner' &&
            !get('SELECT id FROM members WHERE tenant=? AND active=1 AND id=?', s.tenant, p)
          )
            fail(422, 'Select an active workspace member')
          setDeadline(c, 'user/' + p, b.recipient_expiries?.[p])
          run('INSERT INTO credential_shares VALUES(?,?)', c, p)
        }
      run('UPDATE credential_ownership SET visibility=? WHERE conn=?', b.visibility, c)
      run('UPDATE connections SET label=? WHERE id=?', b.label, c)
      for (const g of all(
        "SELECT g.id,COALESCE(i.profile,'owner') AS profile FROM grants g LEFT JOIN grant_issuers i ON g.id=i.grant_id WHERE connection_id=? AND active=1",
        c,
      ))
        if (!available(c, g.profile)) run('UPDATE grants SET active=0 WHERE id=?', g.id)
        else {
          const limit = accessDeadline(c, g.profile)
          if (Number.isFinite(limit))
            run(
              'UPDATE grants SET expires=min(expires,?),access_until=min(access_until,?) WHERE id=?',
              limit,
              limit,
              g.id,
            )
        }
      event(s.tenant, 'Credential sharing updated', c)
      return { ok: true }
    })
  })
  function checkIssuer(g: Row) {
    const issuer =
      get('SELECT profile FROM grant_issuers WHERE grant_id=?', g.id)?.profile ?? 'owner'
    if (
      !available(g.connection_id, issuer) ||
      (issuer !== 'owner' && !get('SELECT id FROM members WHERE id=? AND active=1', issuer))
    )
      fail(401, 'Device access revoked')
  }
  personalVault(api, db, session, event)
  const hostAccess = hosts(api, db, origin, session, event, initializeHostPolicy)
  connectionMove(api, db, { session, event, tx, now })
  const grantWindows = new Map<string, { count: number; until: number }>()
  const counted = new WeakSet<FastifyRequest>()
  const swept = new WeakMap<object, number>()
  // Expired windows are dropped so a flood of distinct sources cannot grow the maps without bound.
  function sweep(map: Map<string, { count: number; until: number }>) {
    if (now() < (swept.get(map) ?? 0)) return
    swept.set(map, now() + 30000)
    for (const [k, v] of map) if (v.until <= now()) map.delete(k)
  }
  function countGrant(r: FastifyRequest, id: string) {
    if (!grantPerMinute || counted.has(r)) return
    counted.add(r)
    sweep(grantWindows)
    const row = grantWindows.get(id)
    if (!row || row.until <= now()) grantWindows.set(id, { count: 1, until: now() + 60000 })
    else if (++row.count > grantPerMinute) fail(429, 'Try again in one minute')
  }
  // The bearer alone, before any body is read: the host proof covers the body, so it is checked
  // by grant().
  function bearer(r: FastifyRequest) {
    if (!/^Bearer [A-Za-z0-9_-]+$/.test(r.headers.authorization || ''))
      fail(401, 'Device bearer required')
    return (
      get(
        'SELECT * FROM grants WHERE access=? AND active=1 AND access_until>? AND expires>?',
        digest((r.headers.authorization || '').replace(/^Bearer /, '')),
        now(),
        now(),
      ) ?? fail(401, 'Device access expired')
    )
  }
  function grant(r: FastifyRequest) {
    const g = bearer(r)
    hostAccess.bound(r, g.id, g.tenant)
    checkIssuer(g)
    countGrant(r, g.id)
    actor(g.id)
    return g
  }
  sshBroker(api, db, {
    session,
    grant,
    identity: hostAccess.identity,
    event,
    seal,
    open,
    issuer: (g) => {
      try {
        checkIssuer(g)
        return true
      } catch {
        return false
      }
    },
  })
  for (const path of ['/admin/activity', '/v1/activity']) {
    api.get(path, async (r, reply) => {
      const q = z
        .object({
          after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
          wait: z.coerce.number().int().min(0).max(20000).default(20000),
        })
        .parse(r.query)
      const authorize = () => {
        if (path === '/v1/activity') {
          const g = grant(r)
          return { tenant: g.tenant, actor: g.id }
        }
        const s = session(r)
        return { tenant: s.tenant, actor: s.role === 'owner' ? undefined : profileId(s) }
      }
      const stop = new AbortController()
      const disconnect = () => stop.abort()
      reply.raw.once('close', disconnect)
      try {
        return await feed.poll(authorize, q.after, stop.signal, q.wait)
      } finally {
        reply.raw.off('close', disconnect)
      }
    })
  }
  api.get('/v1/openapi.json', async () => httpContract)
  api.get('/v1/whoami', async (r) => {
    const g = grant(r)
    return {
      device_id: g.id,
      host_id: get('SELECT host FROM host_grants WHERE grant_id=?', g.id)?.host ?? null,
      label: g.label,
      workspace: g.tenant,
      connection_id: g.connection_id,
      expires_at: iso(g.expires),
    }
  })
  const id = (r: FastifyRequest) => (r.params as { id: string }).id
  const conn = (t: string, c: string) =>
    get('SELECT * FROM connections WHERE tenant=? AND id=?', t, c) ??
    fail(404, 'Connection unavailable')
  const cookie = (v: string) =>
    'op_session=' +
    v +
    '; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800' +
    (origin.startsWith('https:') ? '; Secure' : '')
  db.exec(
    'CREATE TABLE IF NOT EXISTS read_budgets(conn TEXT PRIMARY KEY,day TEXT,used INTEGER,until INTEGER)',
  )
  const attempts = new Map<string, { count: number; until: number }>()
  api.addHook('onRequest', async (r, reply) => {
    reply.header('OpenPassword-Protocol-Version', '1')
    if (
      r.url.startsWith('/v1/') &&
      ![
        '/v1/openapi.json',
        '/v1/chat/completions',
        '/v1/messages',
        '/v1/embeddings',
        '/v1/models',
        '/v1/delegation/check',
      ].includes(
        r.url.split('?')[0],
      )
    ) {
      const names = ['openpassword-protocol-version']
      const values = names.flatMap(
        (key) =>
          r.raw.headersDistinct?.[key] ??
          (r.headers[key] === undefined ? [] : [String(r.headers[key])]),
      )
      const duplicates =
        names.some((key) => (r.raw.headersDistinct?.[key]?.length ?? 0) > 1) ||
        values.some((v) => v.includes(','))
      if (!values.length || duplicates || values.some((v) => v !== '1')) {
        const reason = !values.length
          ? 'header_missing'
          : duplicates
            ? 'header_duplicated'
            : 'version_unsupported'
        return reply.code(426).header('Cache-Control', 'no-store').send({
          code: 'protocol_incompatible',
          reason,
          required: 'OpenPassword-Protocol-Version: 1',
        })
      }
    }
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff')
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(r.method) &&
      r.headers['sec-fetch-site'] === 'cross-site'
    )
      fail(403, 'Cross-site request refused')
    if (r.headers.origin && r.headers.origin !== origin) fail(403, 'Origin refused')
    if (
      !['/v1/youtube/uploads:relay', '/delegate/confirm', '/oidc/confirm', '/oidc/token'].includes(r.url) &&
      !r.url.startsWith('/hooks/') &&
      !['/v1/hubspot/issue-assets', '/v1/gemini/references'].includes(r.url.split('?')[0]) &&
      ['POST', 'PATCH', 'PUT'].includes(r.method) &&
      r.headers['content-type'] &&
      !r.headers['content-type'].startsWith('application/json')
    )
      fail(415, 'Use JSON')
  })
  // A number too large to hold would be read as an infinite value, which a re-written request or a digest turns into
  // null. Every route that reads a JSON body refuses it; routes that keep the bytes parse them the same way first.
  api.addHook('preValidation', async (r) => {
    if (hasNonFinite(r.body)) fail(400, 'A number in the request is too large')
  })
  api.addHook('preHandler', async (r) => {
    if (
      [
        '/admin/login',
        '/auth/password',
        '/auth/passkey/begin',
        '/auth/passkey/finish',
        '/profile/passkeys/begin',
        '/profile/passkeys/finish',
        '/auth/setup',
        '/auth/setup-code',
        '/auth/reset/begin',
        '/auth/reset/confirm',
        '/auth/reset/finish',
        '/auth/apple/start',
        '/auth/github/start',
        '/auth/google/start',
        '/v1/vault/deposits',
        '/v1/hosts/enroll',
        '/v1/hosts/enrollments',
        '/v1/hosts/fleet-enroll',
        '/v1/bundles',
        '/v1/connections/deposits',
        '/v1/secrets/requests',
        '/v1/device/authorizations',
        '/v1/device/token',
        '/v1/delegation/check',
        '/oidc/authorize',
        '/oidc/token',
        '/oidc/pair/claim',
        '/oidc/pair/finalize',
        '/admin/mcp/complete',
      ].includes(r.url.split('?')[0])
    ) {
      const trusted =
        (r.url.startsWith('/v1/device/') || ['/v1/bundles', '/v1/secrets/requests'].includes(r.url.split('?')[0])) &&
        r.headers['openpassword-host']
          ? hostAccess.identity(r)
          : null
      sweep(attempts)
      const k = (trusted ? 'host/' + trusted.id : r.ip) + r.url.split('?')[0],
        row = attempts.get(k)
      if (!row || row.until <= now()) attempts.set(k, { count: 1, until: now() + 60000 })
      else if (++row.count > (trusted ? 2400 : 60)) fail(429, 'Try again in one minute')
    }
  })
  api.setErrorHandler((err: Error & { statusCode?: number }, _r, reply) => {
    const status = err instanceof z.ZodError ? 422 : err.statusCode || 500
    reply.code(status).send({
      detail:
        status >= 500
          ? 'Internal service error'
          : err instanceof z.ZodError
            ? 'Invalid input'
            : err.message,
      // Clients show agents only a detail marked public.
      ...(err instanceof Refusal && status < 500 ? { public: true } : {}),
      // A closed-set code carries no detail, so it is safe to show with a 5xx refusal too.
      ...(err instanceof Refusal && err.code ? { code: err.code } : {}),
    })
  })
  // What a finished model call leaves in the vault, whichever broker made it.
  function settle(tenant: string, op: string, value: Settlement) {
    tx(() => {
      usageLedger.finish(value.execution, value.outcome, value.usage, value.status)
      meter.finish(value.execution, value.usage, value.outcome === 'confirmed')
      run('UPDATE runs SET state=? WHERE id=?', value.outcome, value.execution)
      event(tenant, op + ' · ' + value.outcome + usageLedger.limitNote(value.execution), value.execution)
    })
  }
  const unrecorded = (execution: string) =>
    get("SELECT tenant,actor,op FROM runs WHERE id=? AND state='running'", execution)
  // Records what a released broker left. Only a broker that serves does this: one still proving itself may yet be
  // replaced by a copy of the vault, which would lose what it had recorded.
  let recording: NodeJS.Timeout | undefined
  function recordHandedOver() {
    try {
      files?.apply(
        (execution) => !!unrecorded(execution),
        (value) => {
          const call = unrecorded(value.execution)
          if (call)
            auditContext.run({ actor: call.actor }, () => settle(call.tenant, call.op, value))
        },
      )
    } catch (error) {
      console.warn('Results from the previous broker are not yet recorded: ' + (error as Error).message)
    }
  }
  api.decorate('serveHandover', () => {
    if (!files || recording) return
    recordHandedOver()
    recording = setInterval(recordHandedOver, 250)
    recording.unref()
  })
  const release: Release = async () => {
    if (!files || !closer) throw new HandoverError('handover_unconfigured')
    // Whatever an earlier handover has already delivered is recorded first.
    if (update.phase() === 'serving') recordHandedOver()
    return update.release({
      earlier: files.unfinished,
      streamMs: limits.handover?.streamMs ?? 60000,
      settleMs: limits.handover?.settleMs ?? 10000,
      stopAccepting: () => {
        clearInterval(recording)
        clearInterval(referenceSweep)
        keyDeposits.stop()
        feed.close()
        endActivityStreams()
        closer.begin()
      },
      endWriters: async () => {
        await infrastructure?.close()
        infrastructure = undefined
      },
      lock: (list) => {
        // With the log emptied, closing this connection later changes nothing in a copy being taken.
        if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy)
          throw new HandoverError('handover_store_busy')
        files.announce(list)
        db.exec('PRAGMA query_only=ON')
        owner?.close()
        owner = undefined
      },
    })
  }
  api.decorate('release', release)
  // Waiting readers are answered at once, so that closing does not sit out their wait.
  api.addHook('preClose', async () => {
    feed.close()
    endActivityStreams()
    clearInterval(recording)
    // A broker that has released, or failed to, and is told to stop records its calls now.
    if (update.phase() !== 'serving') update.cutAll()
  })
  api.addHook('onClose', async () => {
    await infrastructure?.close()
    db.close()
    owner?.close()
  })
  keymaster(
    api,
    (r) => ({ tenant: grant(r).tenant }),
    (t) => !!get('SELECT paused FROM stops WHERE tenant=?', t)?.paused,
  )
  delegation(api, db, origin, session, seal, open, event)
  oidc(api, db, origin, session, seal, open, event)
  oidcPairing(api, db, origin, session, event)
  api.get('/health', async () => ({
    status:
      update.phase() !== 'serving'
        ? update.phase()
        : draining
          ? 'draining'
          : infrastructure && !infrastructure.healthy()
            ? 'starting'
            : 'ok',
    drain_supported: true,
    in_flight: inFlight,
    // What runs here, by release tag. The time is the tagged commit's, which a reproducible build can carry.
    version: 'v' + build.version,
    commit: build.state === 'packaged' ? build.commit : null,
    released_at:
      build.state === 'packaged' && build.source_epoch !== null ? new Date(build.source_epoch * 1000).toISOString() : null,
    build,
  }))
  // The connector operations this build knows are shown to the owner only: the surface is not published.
  api.get('/admin/build', async (r) => {
    if (session(r).role !== 'owner') fail(403, 'Owner required')
    return {
      build,
      contract: {
        ops: Object.values(providers)
          .flatMap((p) => p.actions.map((a) => a.id))
          .sort(),
      },
    }
  })
  function startSession(reply: import('fastify').FastifyReply, member?: Row) {
    const s = opaque()
    tx(() => {
      run(
        'INSERT INTO sessions VALUES(?,?,?)',
        digest(s),
        member?.tenant || 'default',
        now() + 28800000,
      )
      if (member) run('INSERT INTO session_members VALUES(?,?)', digest(s), member.id)
      // Every session starts with a sign-in.
      recordSignIn(db, digest(s))
    })
    reply.header('Set-Cookie', cookie(s))
  }
  const writes = consoleWrites(api, db, session, seal, open, now)
  // Order matters: passkey approval, registered by consoleAuth, runs between these two.
  api.addHook('preHandler', writes.replay)
  const consoleOwner = consoleAuth(
    api,
    db,
    origin,
    admin,
    session,
    startSession,
    seal,
    open,
    send,
    event,
    deploymentGoogle,
  )
  api.addHook('preHandler', writes.claim)
  api.post('/admin/login', async (r, reply) => {
    const { token } = z.object({ token: name }).parse(r.body)
    const member =
      !consoleOwner() &&
      !get('SELECT id FROM setup_ticket WHERE id=1') &&
      timingSafeEqual(Buffer.from(digest(token)), Buffer.from(admin))
        ? undefined
        : (get('SELECT * FROM members WHERE token=? AND active=1', digest(token)) ??
          fail(401, 'Invalid access token'))
    startSession(reply, member)
    return { ok: true }
  })
  api.post('/admin/logout', async (r, reply) => {
    run('DELETE FROM sessions WHERE token=?', session(r).token)
    reply.header('Set-Cookie', cookie(''))
    return { ok: true }
  })
  api.post('/admin/workspaces', async (r) => {
    if (session(r).role !== 'owner') fail(403, 'Owner required')
    const { label } = z.object({ label: name }).parse(r.body)
    const w = randomUUID()
    run('INSERT INTO workspaces(id,label) VALUES(?,?)', w, label)
    return { id: w }
  })
  // Workspaces are listed in the owner's order, then by name: one workspace per team, named and ordered as the team
  // list has them. A workspace with no place yet comes after those that have one. The places are kept in a table of
  // their own, so `workspaces` keeps the two columns every earlier release writes by position: a release rolled back
  // to over this database still starts and adds workspaces, and simply ignores the order.
  db.exec('CREATE TABLE IF NOT EXISTS workspace_positions(id TEXT PRIMARY KEY, position INTEGER NOT NULL)')
  const workspaceOrder =
    'FROM workspaces w LEFT JOIN workspace_positions p ON p.id=w.id ORDER BY p.position IS NULL, p.position, w.label COLLATE NOCASE, w.id'
  api.post('/admin/workspaces/order', async (r) => {
    if (session(r).role !== 'owner') fail(403, 'Owner required')
    // The whole list, first to last; each workspace named once. Workspaces left out keep no place.
    const { ids } = z
      .object({ ids: z.array(name).min(1).max(1000) })
      .strict()
      .parse(r.body)
    if (new Set(ids).size !== ids.length) fail(422, 'Name each workspace once')
    return tx(() => {
      for (const id of ids)
        if (!get('SELECT id FROM workspaces WHERE id=?', id)) fail(404, 'Unknown workspace')
      run('DELETE FROM workspace_positions')
      ids.forEach((id, i) => run('INSERT INTO workspace_positions(id,position) VALUES(?,?)', id, i + 1))
      return { workspaces: all('SELECT w.id,w.label ' + workspaceOrder) }
    })
  })
  api.post('/admin/workspaces/:id', async (r) => {
    if (session(r).role !== 'owner') fail(403, 'Owner required')
    const id = name.parse((r.params as { id: string }).id)
    const { label } = z.object({ label: name }).strict().parse(r.body)
    if (!get('SELECT id FROM workspaces WHERE id=?', id)) fail(404, 'Unknown workspace')
    run('UPDATE workspaces SET label=? WHERE id=?', label, id)
    return { id, label }
  })
  api.post('/admin/switch', async (r) => {
    const s = session(r),
      w = z.object({ id: name }).parse(r.body).id
    if (s.role !== 'owner') fail(403, 'Owner required')
    if (!get('SELECT id FROM workspaces WHERE id=?', w)) fail(404, 'Unknown workspace')
    run('UPDATE sessions SET tenant=? WHERE token=?', w, s.token)
    return { ok: true }
  })
  db.exec(
    'CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY, tenant TEXT, title TEXT, username TEXT, envelope TEXT, updated INTEGER)',
  )
  db.exec('CREATE INDEX IF NOT EXISTS items_directory ON items(tenant,title COLLATE NOCASE,id)')
  db.exec(
    'CREATE TABLE IF NOT EXISTS connection_items(conn TEXT PRIMARY KEY,item TEXT NOT NULL); CREATE INDEX IF NOT EXISTS connection_items_by_item ON connection_items(item)',
  )
  const itemDocs = itemFields(db, seal, open)
  const categoryOf = (column: string) => "COALESCE((SELECT category FROM item_meta m WHERE m.item=" + column + "),'password')"
  // The console's Updates tab: look at the latest release, and stage one for the root unit to install (server/updates.ts).
  const upgrades = updates({ home: dir, fetch: transport, identity: () => identity })
  api.get('/admin/updates', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    return upgrades.check(String((r.query as { refresh?: string }).refresh ?? '') === '1')
  })
  api.post('/admin/updates/upgrade', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    const { version, commit, sha256 } = z
      .object({ version: z.string().max(20), commit: z.string().max(40), sha256: z.string().max(64) })
      .strict()
      .parse(r.body)
    const queued = await upgrades.stage(version, 'Owner', { commit, sha256 })
    event(s.tenant, 'Upgrade requested (' + version + ')', version)
    return queued
  })
  api.get('/admin/items', async (r) => {
    const s = session(r)
    const { q, page, category } = z
      .object({
        q: z.string().max(256).default(''),
        page: z.coerce.number().int().min(1).max(1000000).default(1),
        category: z.enum(categories).optional(),
      })
      .parse(r.query)
    const filter =
      'tenant=? AND (instr(lower(title),lower(?))>0 OR instr(lower(username),lower(?))>0)' +
      (category ? ' AND ' + categoryOf('items.id') + '=?' : '')
    const params = category ? [s.tenant, q, q, category] : [s.tenant, q, q]
    const total = get('SELECT count(*) AS n FROM items WHERE ' + filter, ...params)!.n
    const current = Math.min(page, Math.max(1, Math.ceil(total / 30)))
    const rows = all(
      'SELECT id,title,username,updated,' + categoryOf('items.id') + ' AS category FROM items WHERE ' +
        filter +
        ' ORDER BY title COLLATE NOCASE,id LIMIT 30 OFFSET ?',
      ...params,
      (current - 1) * 30,
    )
    return { rows, total, page: current }
  })
  api.get('/admin/items/:id', async (r) => {
    const s = session(r),
      item =
        get('SELECT id,title,username,updated FROM items WHERE tenant=? AND id=?', s.tenant, id(r)) ??
        fail(404, 'Item unavailable in this workspace')
    const version = itemVersion(item.id)
    const doc = itemDocs.visible(item.id, version)
    return { ...item, version, category: itemDocs.category(item.id), tags: doc.tags, fields: doc.fields, secret_fields: itemDocs.secretLabels(item.id, version) }
  })
  api.get('/admin/items/:id/history', async (r) => {
    const s = session(r)
    if (!get('SELECT id FROM items WHERE tenant=? AND id=?', s.tenant, id(r)))
      fail(404, 'Item unavailable in this workspace')
    const { before } = z
      .object({ before: z.coerce.number().int().positive().default(Number.MAX_SAFE_INTEGER) })
      .parse(r.query)
    return all(
      'SELECT id, action, at FROM events WHERE tenant=? AND subject=? AND (?=1 OR actor=?) AND id<? ORDER BY id DESC LIMIT 31',
      s.tenant,
      id(r),
      Number(s.role === 'owner'),
      profileId(s),
      before,
    )
  })
  db.exec(
    "CREATE INDEX IF NOT EXISTS team_item_access ON events(tenant,subject,id DESC) WHERE action='Vault item revealed' AND actor!='owner'",
  )
  api.get('/admin/team-overview', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    const item = get('SELECT id,title FROM items WHERE tenant=? ORDER BY rowid LIMIT 1', s.tenant)
    if (!item) return { item: null, access: null }
    const access = get(
      `SELECT e.id,i.id AS item,i.title,m.label AS member,e.at
       FROM events e JOIN items i ON i.id=e.subject AND i.tenant=e.tenant
       JOIN members m ON m.id=e.actor AND m.tenant=e.tenant
       WHERE e.tenant=? AND e.subject=? AND e.action='Vault item revealed' AND e.actor!='owner'
       ORDER BY e.id DESC LIMIT 1`,
      s.tenant,
      item.id,
    )
    return { item, access: access ?? null }
  })
  api.post('/admin/items', async (r) => {
    const s = session(r),
      b = z
        .object({
          title: name,
          username: z.string().max(500),
          value: z.string().min(1).max(64000),
          category: z.enum(categories).optional(),
          tags: tagsSchema.optional(),
          fields: fieldsSchema.optional(),
        })
        .strict()
        .parse(r.body),
      key = 'item_' + randomUUID()
    // A release signing key is the key access module's own document; any other value under that name is not one.
    if (b.category === 'release_signing_key' && !keyAccess.holdsSigningKey(b.value))
      fail(422, 'A release signing key item holds the signing key document')
    tx(() => {
      run(
        'INSERT INTO items VALUES(?,?,?,?,?,?)',
        key,
        s.tenant,
        b.title,
        b.username,
        seal(b.value, key),
        now(),
      )
      keyAccess.indexValue(key, b.value)
      if (b.category) itemDocs.setCategory(key, b.category as Category)
      if (b.tags?.length || b.fields?.length) itemDocs.write(key, 1, { tags: b.tags ?? [], fields: b.fields ?? [] })
      event(s.tenant, 'Vault item created', key)
    })
    return { id: key }
  })
  // Prior sealed values of an item, so a typo can be fixed in place and any earlier value restored. The current value
  // stays in items.envelope; an item's version is one more than the number of rows kept here.
  db.exec(
    'CREATE TABLE IF NOT EXISTS item_versions(item TEXT NOT NULL, version INTEGER NOT NULL, title TEXT, username TEXT, envelope TEXT NOT NULL, actor TEXT, at INTEGER NOT NULL, PRIMARY KEY(item,version))',
  )
  const tailVersion = db.prepare('SELECT version FROM item_versions WHERE item=? ORDER BY version DESC LIMIT 1')
  const itemVersion = (key: string) => 1 + Number(tailVersion.get(key)?.version ?? 0)
  api.post('/admin/items/:id', async (r) => {
    const s = session(r),
      b = z
        .object({
          expected_version: z.number().int().positive(),
          title: name.optional(),
          username: z.string().max(500).optional(),
          value: z.string().min(1).max(64000).optional(),
          category: z.enum(categories).optional(),
          tags: tagsSchema.optional(),
          fields: fieldsSchema.optional(),
        })
        .strict()
        .refine(
          (x) => x.title !== undefined || x.username !== undefined || x.value !== undefined || x.category !== undefined || x.tags !== undefined || x.fields !== undefined,
          'Nothing to change',
        )
        .parse(r.body),
      key = id(r)
    if (s.role === 'viewer') fail(403, 'Viewers cannot edit items')
    // Everything below is read and written in one transaction, so a delete cannot land between the read and the write.
    return tx(() => {
      const item = get('SELECT * FROM items WHERE id=? AND tenant=?', key, s.tenant) ?? fail(404, 'Item unavailable')
      if (s.role !== 'owner' && (keyAccess.restricted(key) || keyAccess.holdsSigningKey(open(item.envelope, key))))
        fail(403, 'Owner required for a release signing key')
      // The category says what an item may be chosen for, so only the owner changes it.
      if (b.category !== undefined) {
        if (s.role !== 'owner') fail(403, 'Owner required to change a category')
        const value = b.value ?? open(item.envelope, key)
        if (b.category === 'release_signing_key' && !keyAccess.holdsSigningKey(value))
          fail(422, 'A release signing key item holds the signing key document')
        if (b.category !== 'release_signing_key' && (keyAccess.restricted(key) || keyAccess.holdsSigningKey(value)))
          fail(409, 'This item is a release signing key, so it keeps that category')
      }
      // A new value alone must not leave the signing key label on something that is not one.
      if (
        b.value !== undefined &&
        b.category === undefined &&
        itemDocs.category(key) === 'release_signing_key' &&
        !keyAccess.holdsSigningKey(b.value)
      )
        fail(422, 'A release signing key item holds the signing key document. Change its category in the same edit')
      const version = itemVersion(key)
      if (version !== b.expected_version)
        fail(409, 'This item changed since you opened it. Reload it and edit again (now version ' + version + ')')
      run(
        'INSERT INTO item_versions VALUES(?,?,?,?,?,?,?)',
        key,
        version,
        item.title,
        item.username,
        item.envelope,
        profileId(s),
        now(),
      )
      if (
        !run(
          'UPDATE items SET title=?,username=?,envelope=?,updated=? WHERE id=? AND tenant=?',
          b.title ?? item.title,
          b.username ?? item.username,
          b.value === undefined ? item.envelope : seal(b.value, key),
          now(),
          key,
          s.tenant,
        ).changes
      )
        fail(404, 'Item unavailable')
      // Compare inside the write transaction. No durable fingerprint of a secret.
      const changedValue = b.value !== undefined && b.value !== open(item.envelope, key)
      if (b.value !== undefined) keyAccess.indexValue(key, b.value)
      const changedCategory = b.category !== undefined && b.category !== itemDocs.category(key)
      let changedFields = false
      if (b.tags !== undefined || b.fields !== undefined) {
        const was = itemDocs.read(key, version, true)
        if (b.fields !== undefined) {
          const prior = was.fields.filter(f => f.secret)
          const next = b.fields.filter(f => f.secret)
          changedFields = prior.length !== next.length ||
            prior.some((f, i) => f.label !== next[i].label || f.value !== next[i].value)
        }
        itemDocs.write(key, version + 1, { tags: b.tags ?? was.tags, fields: b.fields ?? was.fields })
      }
      if (b.category !== undefined) itemDocs.setCategory(key, b.category)
      if (changedCategory || changedValue || changedFields ||
          (b.username !== undefined && b.username !== item.username))
        keyAccess.endGrants(s.tenant, key)
      // Which fields changed is recorded, never their values.
      event(
        s.tenant,
        'Vault item edited (' + [b.title !== undefined && 'title', b.username !== undefined && 'username', b.value !== undefined && 'value', b.category !== undefined && 'category', b.tags !== undefined && 'tags', b.fields !== undefined && 'fields'].filter(Boolean).join(', ') + ')',
        key,
      )
      return { id: key, version: version + 1 }
    })
  })
  // The versions of an item, newest first, without any value. The current one is listed with the time it was saved.
  api.get('/admin/items/:id/versions', async (r) => {
    const s = session(r),
      item = get('SELECT id,title,username,updated FROM items WHERE id=? AND tenant=?', id(r), s.tenant) ?? fail(404, 'Item unavailable')
    const kept = all('SELECT version,title,username,actor,at FROM item_versions WHERE item=? ORDER BY version DESC', item.id)
    return [{ version: itemVersion(item.id), title: item.title, username: item.username, at: item.updated, current: true }, ...kept]
  })
  // Restoring makes an earlier value the current one as a new version, so the value it replaces stays restorable too.
  api.post('/admin/items/:id/restore', async (r) => {
    const s = session(r),
      b = z.object({ version: z.number().int().positive(), expected_version: z.number().int().positive() }).strict().parse(r.body),
      key = id(r)
    if (s.role === 'viewer') fail(403, 'Viewers cannot edit items')
    return tx(() => {
      const item = get('SELECT * FROM items WHERE id=? AND tenant=?', key, s.tenant) ?? fail(404, 'Item unavailable')
      if (s.role !== 'owner' && (keyAccess.restricted(key) || keyAccess.holdsSigningKey(open(item.envelope, key))))
        fail(403, 'Owner required for a release signing key')
      const current = itemVersion(key)
      if (current !== b.expected_version)
        fail(409, 'This item changed since you opened it. Reload it and try again (now version ' + current + ')')
      const old = get('SELECT * FROM item_versions WHERE item=? AND version=?', key, b.version) ?? fail(404, 'That version is unavailable')
      // A signing key an owner replaced stays out of an editor's reach in the history too.
      if (s.role !== 'owner' && keyAccess.holdsSigningKey(open(old.envelope, key)))
        fail(403, 'Owner required for a release signing key')
      run('INSERT INTO item_versions VALUES(?,?,?,?,?,?,?)', key, current, item.title, item.username, item.envelope, profileId(s), now())
      if (!run('UPDATE items SET title=?,username=?,envelope=?,updated=? WHERE id=? AND tenant=?', old.title, old.username, old.envelope, now(), key, s.tenant).changes)
        fail(404, 'Item unavailable')
      const restored = open(old.envelope, key)
      keyAccess.indexValue(key, restored)
      itemDocs.write(key, current + 1, itemDocs.read(key, b.version, true))
      // Categories are not versioned: an earlier value that is no signing document does not keep that label. Refusing
      // instead would leave a signing key, which keeps its category, unable to return to any earlier value.
      if (itemDocs.category(key) === 'release_signing_key' && !keyAccess.holdsSigningKey(restored))
        itemDocs.setCategory(key, 'password')
      keyAccess.endGrants(s.tenant, key)
      event(s.tenant, 'Vault item restored (version ' + b.version + ')', key)
      return { id: key, version: current + 1 }
    })
  })
  api.post('/admin/items/:id/reveal', async (r) => {
    const s = session(r),
      item =
        get('SELECT * FROM items WHERE id=? AND tenant=?', id(r), s.tenant) ??
        fail(404, 'Item unavailable')
    const value = open(item.envelope, item.id)
    if (s.role !== 'owner' && (keyAccess.restricted(item.id) || keyAccess.holdsSigningKey(value)))
      fail(403, 'Owner required for a release signing key')
    event(s.tenant, 'Vault item revealed', item.id)
    const version = itemVersion(item.id)
    return { value, fields: itemDocs.read(item.id, version, true).fields }
  })
  api.delete('/admin/items/:id', async (r) => {
    const s = session(r)
    // Another workspace's item is unavailable, whatever rules it is under.
    if (!get('SELECT 1 FROM items WHERE id=? AND tenant=?', id(r), s.tenant)) fail(404, 'Item unavailable')
    if (s.role !== 'owner' && keyAccess.restricted(id(r))) fail(403, 'Owner required for a release signing key')
    return tx(() => {
      if (
        get(
          'SELECT 1 FROM connection_items l JOIN connections c ON c.id=l.conn WHERE c.tenant=? AND l.item=?',
          s.tenant,
          id(r),
        )
      )
        fail(
          409,
          'A connection uses this item. Rotate its credential or revoke the connection before deleting the item.',
        )
      if (!run('DELETE FROM items WHERE id=? AND tenant=?', id(r), s.tenant).changes)
        fail(404, 'Item unavailable')
      // Deleting an item deletes every earlier value of it too.
      run('DELETE FROM item_versions WHERE item=?', id(r))
      itemDocs.purge(id(r))
      event(s.tenant, 'Vault item deleted', id(r))
      return { ok: true }
    })
  })
  // Computers that wait to give an agent access, and writes that wait to be approved.
  const pairing = (tenant: string) =>
    all(
      'SELECT p.id,p.label,h.label AS host,p.expires FROM pairs p JOIN host_pairs hp ON hp.pair=p.id JOIN cli_hosts h ON h.id=hp.host WHERE h.tenant=? AND h.revoked=0 AND p.expires>? AND p.grant_id IS NULL AND p.id NOT IN (SELECT pair FROM bundle_lines) ORDER BY p.rowid DESC LIMIT 100',
      tenant,
      now(),
    )
  const pendingRuns = (s: Principal) =>
    all("SELECT id,actor,conn,op,preview,created FROM runs WHERE tenant=? AND state='pending' ORDER BY created", s.tenant).filter((x) => manages(s, x.conn))
  api.get('/admin/workspace', async (r) => {
    const s = session(r),
      t = s.tenant
    return {
      tenant: t,
      role: s.role,
      managed_hosts: hostAccess.managed(t),
      hosts: all(
        'SELECT id,label,revoked,expires,pub IS NOT NULL AS enrolled FROM cli_hosts WHERE tenant=? ORDER BY rowid DESC',
        t,
      ),
      requests: pairing(t).map(({ expires: _, ...p }) => p),
      deposits: s.role === 'owner' ? keyDeposits.waiting(t) : [],
      key_requests: s.role === 'owner' ? keyAccess.waiting(t) : [],
      service_requests: s.role === 'owner' ? mcp.asks(t) : [],
      budget_requests: s.role === 'owner' ? mcp.budgetAsks(t) : [],
      mcp_calls: s.role === 'owner' ? mcp.pending(t) : [],
      api_calls: s.role === 'owner' ? apiCalls.pending(t) : [],
      host_requests: s.role === 'owner' ? hostAccess.returning(t) : [],
      activity_feed: s.role === 'owner' ? notifications.created(t) : null,
      version: releasePackage.version,
      // A packaged release (RELEASE.json present), whose GitHub release notes carry its digests; not a source checkout.
      packaged: !!identity?.includes('+'),
      operation_stops: all('SELECT op FROM operation_stops WHERE tenant=? ORDER BY op', t).map(
        (x) => x.op,
      ),
      provider_stops: all(
        'SELECT provider FROM provider_stops WHERE tenant=? ORDER BY provider',
        t,
      ).map((r) => r.provider),
      billing: all(
        "SELECT g.id,g.connection_id,g.label,b.available,b.tariff,COALESCE(SUM(c.charged),0) AS spent,COALESCE(SUM(CASE WHEN c.state IN ('reserved','held') THEN c.reserved ELSE 0 END),0) AS held FROM model_budgets b JOIN grants g ON b.grant_id=g.id LEFT JOIN model_charges c ON c.grant_id=g.id WHERE g.tenant=? GROUP BY b.grant_id",
        t,
      ).filter((g) => grantManager(s, g)),
      paused: !!get('SELECT paused FROM stops WHERE tenant=?', t)?.paused,
      items:
        (r.query as { items?: string }).items === 'paged'
          ? []
          : all('SELECT id,title,username,updated FROM items WHERE tenant=? ORDER BY title', t),
      apps:
        s.role === 'owner'
          ? all(
              'SELECT id,label,audience,active FROM delegation_apps WHERE tenant=? ORDER BY label',
              t,
            )
          : [],
      directory: [
        { id: 'owner', label: 'Administrator' },
        ...all('SELECT id,label FROM members WHERE tenant=? AND active=1 ORDER BY label', t),
      ],
      members:
        s.role === 'owner' ? all('SELECT id,label,role,active FROM members WHERE tenant=?', t) : [],
      workspaces:
        s.role === 'owner'
          ? all('SELECT w.id,w.label ' + workspaceOrder)
          : all('SELECT id,label FROM workspaces WHERE id=?', t),
      providers,
      connections: all(
        'SELECT id,provider,label,identity,revision,active FROM connections WHERE tenant=? ORDER BY label',
        t,
      )
        .filter((c) => manages(s, c.id) || available(c.id, profileId(s)))
        .map((c) => {
          const a = ownership(c.id),
            manage = manages(s, c.id)
          return {
            ...c,
            private_source:
              manage &&
              !!get(
                'SELECT d.item FROM personal_delegations d JOIN personal_items i ON i.id=d.item WHERE d.conn=? AND i.profile=? AND i.tenant=?',
                c.id,
                profileId(s),
                t,
              ),
            vault_item:
              get(
                'SELECT i.id,i.title FROM connection_items l JOIN items i ON i.id=l.item AND i.tenant=? WHERE l.conn=?',
                t,
                c.id,
              ) ?? null,
            expires_at: deadline(c.id, 'credential'),
            access_expires_at: Number.isFinite(accessDeadline(c.id, profileId(s)))
              ? accessDeadline(c.id, profileId(s))
              : null,
            organization_expires_at: manage ? deadline(c.id, 'organization') : undefined,
            recipient_expiries: manage
              ? Object.fromEntries(
                  all(
                    "SELECT substr(target,6) AS profile,expires FROM credential_deadlines WHERE conn=? AND target LIKE 'user/%'",
                    c.id,
                  ).map((x) => [x.profile, x.expires]),
                )
              : undefined,
            identity: manage ? c.identity : '',
            manage,
            call_policy:
              manage && c.provider === 'stored_secret' ? (secretPolicy(c.id) ?? null) : undefined,
            visibility: a.visibility,
            source:
              a.owner === 'org'
                ? 'Organization'
                : manage
                  ? 'Owned by you'
                  : 'Shared by ' +
                    (a.owner === 'owner'
                      ? 'Administrator'
                      : (get('SELECT label FROM members WHERE id=?', a.owner)?.label ?? 'member')),
            recipients: manage
              ? all('SELECT profile FROM credential_shares WHERE conn=?', c.id).map(
                  (x) => x.profile,
                )
              : [],
          }
        }),
      grants: all(
        `SELECT g.id,g.label,g.connection_id,g.ops,g.expires,g.active,
          (SELECT h.label FROM host_grants hg JOIN cli_hosts h ON h.id=hg.host WHERE hg.grant_id=g.id) AS host,
          (SELECT h.revoked FROM host_grants hg JOIN cli_hosts h ON h.id=hg.host WHERE hg.grant_id=g.id) AS host_revoked,
          (SELECT model FROM model_leases WHERE grant_id=g.id) AS model,
          EXISTS(SELECT 1 FROM model_lease_defaults WHERE grant_id=g.id) AS add_missing_limit,
          (SELECT MAX(at) FROM events WHERE tenant=g.tenant AND subject=g.id AND action='CLI connected') AS connected_at
         FROM grants g WHERE tenant=? ORDER BY g.rowid DESC`,
        t,
      ).filter((g) => grantManager(s, g)),
      approvals: pendingRuns(s)
        .map((x) => ({
          ...x,
          preview:
            x.op === 'loops.contacts.import_chunk'
              ? batchView(db, get('SELECT * FROM batches WHERE approval=?', x.id)!)
              : open(x.preview, x.id + '/preview'),
        })),
      events: all(
        'SELECT action,subject,at,actor FROM events WHERE tenant=? AND (?=1 OR actor=?) ORDER BY id DESC LIMIT 100',
        t,
        Number(s.role === 'owner'),
        profileId(s),
      ),
    }
  })
  api.post('/admin/members', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    const b = z.object({ label: name, role: z.enum(['editor', 'viewer']) }).parse(r.body),
      token = opaque(),
      m = randomUUID()
    tx(() => {
      run('INSERT INTO members VALUES(?,?,?,?,?,1)', m, s.tenant, b.label, b.role, digest(token))
      event(s.tenant, 'Member added · ' + b.role, m)
    })
    return { member_id: m, token }
  })
  api.delete('/admin/members/:id', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    tx(() => {
      if (!run('UPDATE members SET active=0 WHERE tenant=? AND id=?', s.tenant, id(r)).changes)
        fail(404, 'Member unavailable')
      run(
        'UPDATE grants SET active=0 WHERE id IN (SELECT grant_id FROM grant_issuers WHERE profile=?) OR connection_id IN (SELECT conn FROM credential_ownership WHERE owner=?)',
        id(r),
        id(r),
      )
      event(s.tenant, 'Member revoked', id(r))
    })
    return { ok: true }
  })
  api.post('/admin/dispatch', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    const { paused } = z.object({ paused: z.boolean() }).parse(r.body)
    tx(() => {
      run(
        'INSERT INTO stops VALUES(?,?) ON CONFLICT(tenant) DO UPDATE SET paused=excluded.paused',
        s.tenant,
        Number(paused),
      )
      event(s.tenant, paused ? 'Dispatch paused' : 'Dispatch resumed', s.tenant)
    })
    return { paused }
  })
  api.get('/admin/billing/holds', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    return all(
      "SELECT c.execution,g.label,c.reserved,c.created FROM model_charges c JOIN grants g ON c.grant_id=g.id WHERE g.tenant=? AND c.state='held' ORDER BY c.created",
      s.tenant,
    ).map((held) => {
      const note = usageLedger.limitNote(held.execution).replace(' · ', '')
      return note ? { ...held, limit_note: note } : held
    })
  })
  api.post('/admin/billing/holds/:id', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    const b = z
      .object({
        actual_micro_usd: z.number().int().min(0).max(1000000000000),
        evidence_sha256: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .strict()
      .parse(r.body)
    return tx(() => {
      const c =
        get(
          "SELECT c.* FROM model_charges c JOIN grants g ON c.grant_id=g.id WHERE g.tenant=? AND c.execution=? AND c.state='held'",
          s.tenant,
          id(r),
        ) ?? fail(409, 'Charge unavailable')
      run(
        "UPDATE model_charges SET state='reconciled',charged=? WHERE execution=?",
        b.actual_micro_usd,
        c.execution,
      )
      run(
        'UPDATE model_budgets SET available=available+?-? WHERE grant_id=?',
        c.reserved,
        b.actual_micro_usd,
        c.grant_id,
      )
      run('INSERT INTO model_adjustments VALUES(?,?,?)', c.execution, b.evidence_sha256, now())
      event(s.tenant, 'Model charge reconciled' + usageLedger.limitNote(c.execution), c.execution)
      return { state: 'reconciled', charged: b.actual_micro_usd }
    })
  })
  api.post('/admin/dispatch/:provider', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    const p = (r.params as { provider: string }).provider
    if (!Object.hasOwn(providers, p)) fail(404, 'Unknown provider')
    const { paused } = z.object({ paused: z.boolean() }).strict().parse(r.body)
    return tx(() => {
      if (paused) run('INSERT OR IGNORE INTO provider_stops VALUES(?,?)', s.tenant, p)
      else run('DELETE FROM provider_stops WHERE tenant=? AND provider=?', s.tenant, p)
      event(s.tenant, paused ? 'Provider dispatch paused' : 'Provider dispatch resumed', p)
      return { provider: p, paused }
    })
  })
  api.post('/admin/dispatch/:provider/:operation', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    const { provider, operation } = r.params as { provider: string; operation: string }
    if (
      !Object.hasOwn(providers, provider) ||
      !providers[provider].actions.some((a) => a.id === operation)
    )
      fail(404, 'Unknown operation')
    const { paused } = z.object({ paused: z.boolean() }).strict().parse(r.body)
    return tx(() => {
      if (paused) run('INSERT OR IGNORE INTO operation_stops VALUES(?,?)', s.tenant, operation)
      else run('DELETE FROM operation_stops WHERE tenant=? AND op=?', s.tenant, operation)
      event(
        s.tenant,
        paused ? 'Operation dispatch paused' : 'Operation dispatch resumed',
        operation,
      )
      return { operation, paused }
    })
  })
  function checkDispatch(tenant: string, provider: string, operation?: string) {
    if (
      operation &&
      get('SELECT op FROM operation_stops WHERE tenant=? AND op=?', tenant, operation)
    )
      fail(423, 'Operation dispatch paused')
    if (get('SELECT provider FROM provider_stops WHERE tenant=? AND provider=?', tenant, provider))
      fail(423, 'Provider dispatch paused')
    if (get('SELECT paused FROM stops WHERE tenant=?', tenant)?.paused)
      fail(423, 'Workspace dispatch paused')
  }
  api.get('/v1/session', async (r) => {
    const g = grant(r)
    return {
      device_id: g.id,
      access_expires_at: iso(g.access_until),
      grant_expires_at: iso(g.expires),
      connection_id: g.connection_id,
    }
  })
  api.get('/v1/capabilities', async (r) => {
    const g = grant(r),
      c = conn(g.tenant, g.connection_id),
      ops: string[] = JSON.parse(g.ops)
    return {
      connection_id: c.id,
      connection_revision: String(c.revision),
      external_identity: deviceIdentity(g, c),
      label: c.label,
      operations: providers[c.provider].actions
        .filter((a) => ops.includes(a.id))
        .map((a) => ({
          ...a,
          connector_revision: connectorRevision(c.provider, a.id),
          approval:
            a.id === secretCallOperation ? 'exact_unless_get' : a.method === 'GET' ? 'none' : 'exact',
          ...(a.id === secretCallOperation ? { call_policy: secretPolicy(c.id) ?? null } : {}),
        })),
      resources: JSON.parse(get('SELECT labels FROM resources WHERE conn=?', c.id)?.labels || '[]'),
      model_lease:
        get('SELECT model,remaining,max_tokens FROM model_leases WHERE grant_id=?', g.id) || null,
    }
  })
  const intake = intakeKeys()
  db.exec(
    'CREATE TABLE IF NOT EXISTS intake_tickets(id TEXT PRIMARY KEY,owner TEXT,tenant TEXT,expires INTEGER)',
  )
  api.post('/admin/intake', async (r) => {
    const s = session(r),
      ticket = opaque()
    run('DELETE FROM intake_tickets WHERE expires<=?', now())
    run(
      'INSERT INTO intake_tickets VALUES(?,?,?,?)',
      digest(ticket),
      s.token,
      s.tenant,
      now() + 60000,
    )
    return { ticket, publicKey: intake.publicKey }
  })
  function intakeBody(r: FastifyRequest, field: string) {
    const b = z.record(z.string(), z.unknown()).parse(r.body)
    if (!Object.hasOwn(b, 'sealed')) return b
    const s = session(r),
      e = envelope.parse(b.sealed)
    if (
      !run(
        'DELETE FROM intake_tickets WHERE id=? AND owner=? AND tenant=? AND expires>?',
        digest(e.ticket),
        s.token,
        s.tenant,
        now(),
      ).changes
    )
      fail(403, 'Intake ticket expired')
    try {
      const { sealed, ...rest } = b
      return { ...rest, [field]: intake.unseal(e) }
    } catch {
      return fail(422, 'Invalid sealed input')
    }
  }
  db.exec(
    'CREATE TABLE IF NOT EXISTS oauth_states(id TEXT PRIMARY KEY,session TEXT,tenant TEXT,expires INTEGER,envelope TEXT)',
  )
  const notionCallback = origin + '/api/oauth/notion/callback'
  api.post('/admin/oauth/notion', async (r) => {
    const s = session(r),
      b = oauthConfig
        .pick({
          label: true,
          client_id: true,
          client_secret: true,
          ownership: true,
          expires_at: true,
        })
        .strict()
        .parse(intakeBody(r, 'client_secret')),
      state = opaque(),
      id = digest(state)
    run('DELETE FROM oauth_states WHERE expires<=?', now())
    run(
      'INSERT INTO oauth_states VALUES(?,?,?,?,?)',
      id,
      s.token,
      s.tenant,
      now() + 600000,
      seal({ ...b, provider: 'notion' }, id),
    )
    return { url: notionAuthorize(b.client_id, state, notionCallback) }
  })
  api.get('/oauth/notion/callback', async (r, reply) => {
    const s = session(r)

    const { code, state } = z
      .object({ code: z.string().min(1).max(4000), state: name })
      .parse(r.query)
    const key = digest(state),
      row =
        get(
          'SELECT * FROM oauth_states WHERE id=? AND session=? AND tenant=? AND expires>?',
          key,
          s.token,
          s.tenant,
          now(),
        ) ?? fail(400, 'Authorization expired')
    const b = open(row.envelope, key)
    if (b.provider !== 'notion') fail(400, 'Wrong authorization provider')
    if (!run('DELETE FROM oauth_states WHERE id=?', key).changes) fail(400, 'Authorization expired')
    const token = await notionToken(
      b.client_id,
      b.client_secret,
      { grant_type: 'authorization_code', code, redirect_uri: notionCallback },
      send,
    )
    if (!token.workspace_id) fail(400, 'Notion workspace unavailable')
    const live = session(r)
    if (live.tenant !== s.tenant) fail(403, 'Workspace changed')
    const c = 'con_' + randomUUID()
    tx(() => {
      run(
        'INSERT INTO connections VALUES(?,?,?,?,?,1,?,1)',
        c,
        s.tenant,
        'notion',
        b.label,
        token.workspace_id!,
        seal(
          {
            ...b,
            ...token,
            expires: token.expires_in ? now() + token.expires_in * 1000 : Number.MAX_SAFE_INTEGER,
          },
          c,
        ),
      )
      run('INSERT INTO resources VALUES(?,?)', c, '[]')
      recordOwner(session(r), c, b.ownership, b.expires_at)
      event(s.tenant, 'Notion workspace connected', c)
    })
    // As for Google: back on Connections, which names the new connection, not on the landing page.
    return reply.redirect(origin + '/vault/' + c + '?connected=' + encodeURIComponent(c))
  })
  const callback = origin + '/api/oauth/google/callback'
  api.post('/admin/oauth/google', async (r) => {
    const s = session(r),
      b = oauthConfig.parse(intakeBody(r, 'client_secret')),
      state = opaque(),
      verifier = opaque()
    run('DELETE FROM oauth_states WHERE expires<=?', now())
    run(
      'INSERT INTO oauth_states VALUES(?,?,?,?,?)',
      digest(state),
      s.token,
      s.tenant,
      now() + 600000,
      seal({ ...b, verifier }, digest(state)),
    )
    return { url: authorize(b.client_id, b.scope, state, verifier, callback) }
  })
  // Reconnect: sign in to Google again for a connection that already exists, with its own client. The callback puts
  // the new tokens on that same connection, so every agent access built on it keeps working (no new connection ID).
  api.post('/admin/connections/:id/oauth-reconnect', async (r) => {
    const s = session(r),
      c = conn(s.tenant, id(r))
    own(r, c.id)
    if (!c.active || c.provider !== 'google_workspace')
      fail(409, 'Select an active Google connection')
    const value = storedCredential(c)
    if (typeof value === 'string' || !value.client_id)
      fail(409, 'Select an active Google connection')
    const b = z
      .object({ scope: oauthConfig.shape.scope.optional() })
      .strict()
      .parse(r.body ?? {})
    // Connections made before the scope was kept do not know it: the owner picks it once.
    const scope =
      b.scope ??
      value.scope ??
      fail(
        409,
        'Choose what Google should allow: this connection was made before OpenPassword kept it',
      )
    const state = opaque(),
      verifier = opaque()
    run('DELETE FROM oauth_states WHERE expires<=?', now())
    run(
      'INSERT INTO oauth_states VALUES(?,?,?,?,?)',
      digest(state),
      s.token,
      s.tenant,
      now() + 600000,
      seal(
        {
          reconnect: c.id,
          // The credential this sign-in set out to renew; a later one is not overwritten.
          revision: c.revision,
          client_id: value.client_id,
          client_secret: value.client_secret,
          scope,
          verifier,
        },
        digest(state),
      ),
    )
    return { url: authorize(value.client_id, scope, state, verifier, callback) }
  })
  api.get('/oauth/google/callback', async (r, reply) => {
    const s = session(r)

    const { code, state } = z
      .object({ code: z.string().min(1).max(4000), state: name })
      .parse(r.query)
    const row = tx(() => {
      const a =
        get(
          'SELECT * FROM oauth_states WHERE id=? AND session=? AND tenant=? AND expires>?',
          digest(state),
          s.token,
          s.tenant,
          now(),
        ) ?? fail(400, 'Authorization expired')
      if (open(a.envelope, a.id).provider === 'notion') fail(400, 'Wrong authorization provider')
      run('DELETE FROM oauth_states WHERE id=?', a.id)
      return a
    })
    const b = open(row.envelope, row.id)
    const token = await exchange(
      {
        client_id: b.client_id,
        client_secret: b.client_secret,
        code,
        code_verifier: b.verifier,
        redirect_uri: callback,
        grant_type: 'authorization_code',
      },
      send,
    )
    const res = await send('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: 'Bearer ' + token.access_token },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) fail(400, 'Google identity unavailable')
    const identity = z
      .object({ email: z.email(), email_verified: z.literal(true) })
      .parse(await res.json())
    if (b.reconnect) {
      const existing = conn(s.tenant, b.reconnect)
      // Another Google account changes nothing; the page says which account to pick (a browser lands here).
      if (existing.identity !== identity.email)
        return reply.redirect(
          origin +
            '/vault/' +
            existing.id +
            '?other_account=' +
            encodeURIComponent(existing.id) +
            '&signed_in_as=' +
            encodeURIComponent(identity.email),
        )
      const previous = storedCredential(existing)
      const renewed = {
        client_id: b.client_id,
        client_secret: b.client_secret,
        scope: b.scope,
        ...token,
        refresh_token:
          token.refresh_token ||
          (typeof previous === 'string' ? undefined : previous.refresh_token),
        expires: now() + token.expires_in * 1000,
      }
      // Same connection, new revision, as for a rotated key: callers that pinned the old revision re-read it.
      if (
        !run(
          'UPDATE connections SET secret=?,revision=revision+1 WHERE id=? AND tenant=? AND revision=? AND active=1',
          seal(renewed, existing.id),
          existing.id,
          s.tenant,
          b.revision,
        ).changes
      )
        fail(409, 'Connection changed')
      event(s.tenant, 'Google account reconnected', existing.id)
      return reply.redirect(origin + '/vault/' + existing.id + '?reconnected=' + encodeURIComponent(existing.id))
    }
    const c = 'con_' + randomUUID()
    const bundle = {
      client_id: b.client_id,
      client_secret: b.client_secret,
      // Kept so Reconnect can ask Google for the same access again.
      scope: b.scope,
      ...token,
      expires: now() + token.expires_in * 1000,
    }
    tx(() => {
      run(
        'INSERT INTO connections VALUES(?,?,?,?,?,1,?,1)',
        c,
        s.tenant,
        'google_workspace',
        b.label,
        identity.email,
        seal(bundle, c),
      )
      run('INSERT INTO resources VALUES(?,?)', c, JSON.stringify(b.resources || []))
      recordOwner(session(r), c, b.ownership, b.expires_at)
      event(s.tenant, 'Google account connected', c)
    })
    // Back where the connection now is, with a confirmation, not on the landing page without a word.
    return reply.redirect(origin + '/vault/' + c + '?connected=' + encodeURIComponent(c))
  })
  const refreshes = new Map<string, Promise<string>>()
  // A release signing value is refused when it is read, not only when a connection is linked to it: a link made by an
  // earlier release is still there after an upgrade.
  function storedCredential(c: Row) {
    const value = heldCredential(c)
    if (keyAccess.holdsSigningKey(value))
      fail(409, 'This connection names a release signing key, which no connection can use')
    return value
  }
  function heldCredential(c: Row) {
    if (c.secret) return open(c.secret, c.id)
    const item = get(
      'SELECT i.id,i.envelope FROM connection_items l JOIN items i ON i.id=l.item AND i.tenant=? WHERE l.conn=?',
      c.tenant,
      c.id,
    )
    if (!c.active || !item) return fail(409, 'Credential unavailable')
    return open(item.envelope, item.id)
  }
  async function credential(c: Row, force = false): Promise<string> {
    if ((deadline(c.id, 'credential') ?? Infinity) <= now()) fail(403, 'Credential expired')
    const value = storedCredential(c)
    if (typeof value === 'string')
      return scopedToken(
        c.provider,
        value,
        send,
        c.provider === 'bluesky' && c.identity.startsWith('did:') ? c.identity : undefined,
      )
    if (!force && value.expires > now() + 60000) return value.access_token
    if (!value.refresh_token) return fail(409, 'Reconnect this account')
    const existing = refreshes.get(c.id)
    if (existing) return existing
    const pending = (async () => {
      const next =
        c.provider === 'notion'
          ? await notionToken(
              value.client_id,
              value.client_secret,
              { grant_type: 'refresh_token', refresh_token: value.refresh_token },
              send,
            )
          : await exchange(
              {
                client_id: value.client_id,
                client_secret: value.client_secret,
                refresh_token: value.refresh_token,
                grant_type: 'refresh_token',
              },
              send,
            )
      if ('workspace_id' in next && next.workspace_id && next.workspace_id !== c.identity)
        fail(409, 'Workspace identity changed')
      const bundle = {
        ...value,
        ...next,
        refresh_token: next.refresh_token || value.refresh_token,
        expires: next.expires_in ? now() + next.expires_in * 1000 : Number.MAX_SAFE_INTEGER,
      }
      if (
        !run(
          'UPDATE connections SET secret=? WHERE id=? AND revision=? AND active=1',
          seal(bundle, c.id),
          c.id,
          c.revision,
        ).changes
      )
        fail(409, 'Connection changed')
      return next.access_token
    })()
    refreshes.set(c.id, pending)
    try {
      return await pending
    } finally {
      refreshes.delete(c.id)
    }
  }
  api.post('/admin/connections/:id/oauth-refresh', async (r) => {
    const s = session(r),
      c = conn(s.tenant, id(r))
    own(r, c.id)
    if (!c.active || typeof storedCredential(c) === 'string')
      fail(409, 'Select an active OAuth connection')
    await credential(c, true)
    event(s.tenant, 'OAuth credential refreshed', c.id)
    return { ok: true }
  })
  db.exec(
    'CREATE TABLE IF NOT EXISTS resources(conn TEXT PRIMARY KEY,labels TEXT); CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY,conn TEXT,actor TEXT,expires INTEGER,value TEXT)',
  )
  // Expired artifacts are removed from the store, whichever operation made them, and what is kept is bounded.
  const artifactMax = limits.artifactBytes ?? ARTIFACT_BYTES_MAX
  const pruneArtifacts = () => run('DELETE FROM artifacts WHERE expires<=?', now())
  const artifactBytes = (tenant: string) =>
    Number(
      get(
        'SELECT COALESCE(SUM(length(a.value)),0) AS n FROM artifacts a JOIN connections c ON c.id=a.conn WHERE c.tenant=? AND a.expires>?',
        tenant,
        now(),
      )!.n,
    )
  // Every producer of artifacts stores through here: expired ones go first, and what a workspace keeps is bounded.
  function storeArtifact(tenant: string, conn: string, actor: string, id: string, value: unknown) {
    const sealed = seal(value, id)
    pruneArtifacts()
    if (artifactBytes(tenant) + sealed.length > artifactMax) throw new ArtifactFull()
    run('INSERT INTO artifacts VALUES(?,?,?,?,?)', id, conn, actor, now() + 900000, sealed)
  }
  const artifactSweep = setInterval(() => {
    try {
      pruneArtifacts()
    } catch (e) {
      console.warn('Expired artifacts were not removed: ' + (e as Error).message)
    }
  }, 60000)
  artifactSweep.unref()
  api.addHook('preClose', async () => clearInterval(artifactSweep))
  // Staged reference images are wiped when they expire: at startup and on a timer, not only when the
  // next one comes.
  const references = geminiReferences(db, seal, open)
  references.sweep()
  const referenceSweep = setInterval(() => {
    // A broker handing the vault over writes nothing more; its successor sweeps at start.
    if (update.phase() !== 'serving' || draining) return
    try {
      references.sweep()
    } catch (e) {
      console.warn('Expired reference images were not removed: ' + (e as Error).message)
    }
  }, 60000)
  referenceSweep.unref()
  api.addHook('preClose', async () => clearInterval(referenceSweep))
  api.get('/v1/artifacts/:id', async (r, reply) => {
    const g = grant(r)
    pruneArtifacts()
    const
      a =
        get(
          'SELECT * FROM artifacts WHERE id=? AND actor=? AND conn=? AND expires>?',
          id(r),
          g.id,
          g.connection_id,
          now(),
        ) ?? fail(404, 'Artifact unavailable')
    if (!conn(g.tenant, a.conn).active) fail(404, 'Artifact unavailable')
    const value = open(a.value, a.id)
    if (value?.binary === true)
      return reply
        .type(typeof value.media_type === 'string' ? value.media_type : 'application/octet-stream')
        .header(
          'Content-Disposition',
          'attachment; filename="' + (typeof value.filename === 'string' ? value.filename : 'receipt') + '"',
        )
        .send(Buffer.from(value.base64, 'base64'))
    return reply
      .type('application/json')
      .header('Content-Disposition', 'attachment; filename="gmail-page.json"')
      .send(Buffer.from(value))
  })
  // The one way a connection row is written, from the console and from an approved key deposit alike.
  function storeConnection(
    principal: Principal,
    c: string,
    b: {
      provider: string
      label: string
      external_identity: string
      resources?: string[]
      ownership?: 'organization' | 'personal'
      expires_at?: number | null
    },
    envelope: string,
  ) {
    run(
      'INSERT INTO connections VALUES(?,?,?,?,?,1,?,1)',
      c,
      principal.tenant,
      b.provider,
      b.label,
      b.external_identity,
      envelope,
    )
    run('INSERT INTO resources VALUES(?,?)', c, JSON.stringify(b.resources || []))
    recordOwner(principal, c, b.ownership, b.expires_at)
  }
  function linkItem(principal: Principal, connection: string, itemId: string) {
    if (principal.role === 'viewer') fail(403, 'Workspace editor required to use a stored value')
    const item =
      get('SELECT id,envelope FROM items WHERE id=? AND tenant=?', itemId, principal.tenant) ??
      fail(404, 'Item unavailable')
    if (keyAccess.restricted(String(item.id)))
      fail(409, 'This item is a release signing key: a connection cannot use it')
    const value = open(item.envelope, item.id)
    if (keyAccess.holdsSigningKey(value))
      fail(409, 'This item holds a release signing key: a connection cannot use it')
    connectionInput.shape.secret.parse(value)
    run(
      'INSERT INTO connection_items(conn,item) VALUES(?,?) ON CONFLICT(conn) DO UPDATE SET item=excluded.item',
      connection,
      item.id,
    )
  }
  api.post('/admin/connections', async (r) => {
    const principal = session(r),
      t = principal.tenant
    const input = intakeBody(r, 'secret')
    const privateSource = input.private_source
    if (privateSource !== undefined) {
      z.string().uuid().parse(privateSource)
      if (
        input.ownership !== 'personal' ||
        !('sealed' in (r.body as Record<string, unknown>)) ||
        'vault_item_id' in input ||
        !get(
          'SELECT id FROM personal_items WHERE id=? AND tenant=? AND profile=?',
          String(privateSource),
          t,
          profileId(principal),
        )
      )
        fail(403, 'Private item owner required')
      delete input.private_source
    }
    const linked = 'vault_item_id' in input
    const b = linked
      ? connectionInput.omit({ secret: true }).extend({ vault_item_id: name }).parse(input)
      : connectionInput.parse(input)
    if (
      b.provider === 'remote_gateway' &&
      (!remote ||
        !('secret' in b) ||
        typeof b.secret !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(b.secret))
    )
      fail(422, 'Provide a scoped access token issued by the separate gateway')
    if (!Object.hasOwn(providers, b.provider)) fail(422, 'Unknown provider')
    const c = 'con_' + randomUUID()
    tx(() => {
      if ('vault_item_id' in b) linkItem(principal, c, b.vault_item_id)
      storeConnection(session(r), c, b, 'secret' in b ? seal(b.secret, c) : '')
      if (b.provider === 'remote_gateway')
        run('INSERT INTO model_custodians VALUES(?,?)', c, remote!)
      if (privateSource)
        run('INSERT INTO personal_delegations VALUES(?,?)', c, String(privateSource))
      event(t, privateSource ? 'Private credential delegated' : 'Connection added', c)
    })
    return { connection_id: c }
  })
  api.post('/admin/connections/:id/rotate', async (r) => {
    const principal = session(r),
      t = principal.tenant,
      c = conn(t, id(r))
    own(r, c.id)
    if (!c.active) fail(409, 'Connection revoked')
    const input = intakeBody(r, 'secret')
    const source = z
      .union([
        z.object({ secret: connectionInput.shape.secret }).strict(),
        z.object({ vault_item_id: name }).strict(),
      ])
      .parse(input)
    if (
      c.provider === 'remote_gateway' &&
      (!remote ||
        get('SELECT origin FROM model_custodians WHERE connection=?', c.id)?.origin !== remote ||
        !('secret' in source) ||
        !/^[A-Za-z0-9_-]{43}$/.test(source.secret))
    )
      fail(422, 'Recreate a connection for a changed custodian or rotate its scoped access token')
    tx(() => {
      run('DELETE FROM personal_delegations WHERE conn=?', c.id)
      if ('vault_item_id' in source) linkItem(principal, c.id, source.vault_item_id)
      else run('DELETE FROM connection_items WHERE conn=?', c.id)
      run(
        'UPDATE connections SET secret=?,revision=revision+1 WHERE id=?',
        'secret' in source ? seal(source.secret, c.id) : '',
        c.id,
      )
      event(t, 'Credential rotated', c.id)
    })
    return { ok: true }
  })
  api.delete('/admin/connections/:id', async (r) => {
    const t = session(r).tenant,
      c = conn(t, id(r))
    own(r, c.id)
    tx(() => {
      run('DELETE FROM connection_items WHERE conn=?', c.id)
      run("UPDATE connections SET active=0,secret='',revision=revision+1 WHERE id=?", c.id)
      run('UPDATE grants SET active=0 WHERE connection_id=?', c.id)
      run("UPDATE runs SET state='denied' WHERE conn=? AND state IN ('approved','pending')", c.id)
      event(t, 'Connection revoked', c.id)
    })
    return { ok: true }
  })
  // What an agent may call with a stored key. A change raises the connection's revision, so a call approved or
  // prepared under the earlier policy is refused rather than sent under the new one.
  db.exec(
    'CREATE TABLE IF NOT EXISTS secret_call_policies(conn TEXT PRIMARY KEY,policy TEXT NOT NULL)',
  )
  // Connections whose owner allows the stored key itself to be revealed to an enrolled host (off by default).
  db.exec('CREATE TABLE IF NOT EXISTS secret_reveal_allowed(conn TEXT PRIMARY KEY)')
  // The addresses this broker listens on, which a stored-key call may never reach.
  function ownAddresses() {
    try {
      // A Unix socket path names no address a call could reach.
      return api.addresses().flatMap((a) => (typeof a === 'string' ? [] : [a.address]))
    } catch {
      return []
    }
  }
  function recheckSecretCall(grantId: string, op: string, c: Row, policy: CallPolicy) {
    const g = get('SELECT * FROM grants WHERE id=? AND active=1 AND expires>?', grantId, now())
    if (!g || g.connection_id !== c.id || !JSON.parse(g.ops).includes(op))
      throw new Unsent('GRANT_CHANGED', 'grant_changed')
    try {
      checkDispatch(g.tenant, c.provider, op)
    } catch {
      throw new Unsent('DISPATCH_PAUSED', 'dispatch_paused')
    }
    const live = get('SELECT active,revision FROM connections WHERE tenant=? AND id=?', g.tenant, c.id)
    if (!live || !live.active || live.revision !== c.revision)
      throw new Unsent('CONNECTION_CHANGED', 'connection_changed')
    if (JSON.stringify(secretPolicy(c.id) ?? null) !== JSON.stringify(policy))
      throw new Unsent('CONNECTION_CHANGED', 'connection_changed')
  }
  function secretPolicy(c: string): CallPolicy | undefined {
    const row = get('SELECT policy FROM secret_call_policies WHERE conn=?', c)
    return row ? callPolicy.parse(JSON.parse(String(row.policy))) : undefined
  }
  function policyTarget(r: FastifyRequest) {
    const t = session(r).tenant,
      c = conn(t, id(r))
    own(r, c.id)
    if (c.provider !== 'stored_secret') fail(422, 'Only a stored secret takes a call policy')
    if (!c.active) fail(409, 'Connection revoked')
    return { t, c }
  }
  api.put('/admin/connections/:id/call-policy', async (r) => {
    const { t, c } = policyTarget(r),
      policy = callPolicy.parse(r.body)
    // An address written into the policy is checked now; a name is checked each time it is resolved.
    const host = new URL(policy.origin).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (isIP(host) && privateAddress(host) && !egressHosts.has(host))
      fail(422, 'A stored key may be sent only to a public address')
    tx(() => {
      run(
        'INSERT INTO secret_call_policies VALUES(?,?) ON CONFLICT(conn) DO UPDATE SET policy=excluded.policy',
        c.id,
        JSON.stringify(policy),
      )
      run('UPDATE connections SET revision=revision+1 WHERE id=?', c.id)
      event(t, 'Call policy set', c.id)
    })
    return { connection_id: c.id, revision: String(conn(t, c.id).revision), policy }
  })
  api.delete('/admin/connections/:id/call-policy', async (r) => {
    const { t, c } = policyTarget(r)
    tx(() => {
      if (!run('DELETE FROM secret_call_policies WHERE conn=?', c.id).changes)
        fail(404, 'No call policy')
      run('UPDATE connections SET revision=revision+1 WHERE id=?', c.id)
      event(t, 'Call policy removed', c.id)
    })
    return { connection_id: c.id, revision: String(conn(t, c.id).revision) }
  })
  api.put('/admin/connections/:id/reveal', async (r) => {
    const { t, c } = policyTarget(r),
      body = z.object({ allowed: z.literal(true) }).strict().parse(r.body)
    tx(() => {
      run('INSERT OR IGNORE INTO secret_reveal_allowed VALUES(?)', c.id)
      run('UPDATE connections SET revision=revision+1 WHERE id=?', c.id)
      event(t, 'Reveal allowed', c.id)
    })
    return { connection_id: c.id, revision: String(conn(t, c.id).revision), allowed: body.allowed }
  })
  api.delete('/admin/connections/:id/reveal', async (r) => {
    const { t, c } = policyTarget(r)
    tx(() => {
      if (!run('DELETE FROM secret_reveal_allowed WHERE conn=?', c.id).changes) fail(404, 'Reveal is not allowed')
      run('UPDATE connections SET revision=revision+1 WHERE id=?', c.id)
      event(t, 'Reveal turned off', c.id)
    })
    return { connection_id: c.id, revision: String(conn(t, c.id).revision) }
  })
  function issue(g: Row) {
    const access = opaque(),
      refresh = opaque(),
      until = Math.min(now() + 900000, g.expires)
    run(
      'UPDATE grants SET access=?,refresh=?,access_until=? WHERE id=?',
      digest(access),
      digest(refresh),
      until,
      g.id,
    )
    return {
      device_id: g.id,
      access_token: access,
      refresh_token: refresh,
      access_expires_at: iso(until),
      refresh_expires_at: iso(g.expires),
    }
  }
  api.post('/v1/device/authorizations', async (r) => {
    const label = z.object({ device_name: name }).parse(r.body).device_name,
      code = opaque(),
      u = randomBytes(5).toString('hex').toUpperCase(),
      p = randomUUID()
    const host = hostAccess.identity(r)
    // Where every workspace needs a computer, a bare code could never be approved: say what to do instead.
    if (!host && !hostAccess.codesAccepted())
      fail(
        409,
        'Agents here ask through a connected computer. Connect this computer under Settings → Computers, set OPENPASSWORD_HOST_SOCKET to its bridge socket, then run openpassword pair again.',
      )
    // A request from an enrolled computer waits for its workspace owner, who may not be looking: it lasts a day and is
    // logged in that workspace's activity, as that computer, which wakes an open /activity page. A bare device code
    // belongs to no workspace yet, so it stays short.
    const exp = now() + (host ? pairLimits.hostLifetimeMs : pairLimits.codeLifetimeMs)
    if (host) actor(String(host.id))
    tx(() => {
      run('DELETE FROM pairs WHERE expires<=?', now())
      // A day-long request is bounded per computer, checked before anything is stored or logged.
      if (
        host &&
        Number(
          get(
            'SELECT count(*) AS n FROM host_pairs hp JOIN pairs p ON p.id=hp.pair WHERE hp.host=? AND p.expires>? AND p.grant_id IS NULL AND p.id NOT IN (SELECT pair FROM bundle_lines)',
            String(host.id),
            now(),
          )?.n,
        ) >= pairLimits.hostWaiting
      )
        fail(409, 'This computer already has ' + pairLimits.hostWaiting + ' agent access requests waiting for the owner')
      run('INSERT INTO pairs VALUES(?,?,?,?,?,NULL)', p, digest(code), digest(u), label, exp)
      if (host) {
        run('INSERT INTO host_pairs VALUES(?,?)', p, String(host.id))
        event(String(host.tenant), 'Agent access requested', p)
      }
    })
    return {
      pairing_id: p,
      device_code: code,
      user_code: u,
      verification_url: origin + '/device',
      expires_at: iso(exp),
      interval_seconds: 5,
    }
  })
  db.exec(
    'CREATE TABLE IF NOT EXISTS model_leases(grant_id TEXT PRIMARY KEY,model TEXT,max_tokens INTEGER,remaining INTEGER)',
  )
  // The leases that supply a request's missing length limit. A table of its own: the lease table keeps the shape the
  // previous release writes.
  db.exec('CREATE TABLE IF NOT EXISTS model_lease_defaults(grant_id TEXT PRIMARY KEY)')
  db.exec(
    'CREATE TABLE IF NOT EXISTS call_budgets(grant_id TEXT PRIMARY KEY,total INTEGER NOT NULL,used INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS draft_limits(actor TEXT PRIMARY KEY,daily INTEGER,until INTEGER); CREATE TABLE IF NOT EXISTS draft_usage(actor TEXT,day TEXT,used INTEGER,PRIMARY KEY(actor,day))',
  )
  // A grant's daily WhatsApp send cap, shared by template and freeform sends. Tables of their own, like the draft ones.
  db.exec(
    'CREATE TABLE IF NOT EXISTS send_limits(actor TEXT PRIMARY KEY,daily INTEGER,until INTEGER); CREATE TABLE IF NOT EXISTS send_usage(actor TEXT,day TEXT,used INTEGER,PRIMARY KEY(actor,day))',
  )
  const whatsappSends = ['twilio.messages.send', twilioTemplateSend]
  const sendLimit = (actor: string) =>
    get('SELECT daily FROM send_limits WHERE actor=? AND until>?', actor, now())?.daily as
      | number
      | undefined
  const sendDay = () => iso(limits.sendClock?.() ?? now()).slice(0, 10)
  const sendsUsed = (actor: string, day = sendDay()) =>
    (get('SELECT used FROM send_usage WHERE actor=? AND day=?', actor, day)?.used as number) || 0
  // Counts one send against the grant's cap for today. Null when the grant has no cap; false when today's is used up.
  // Attempts are counted: a send the provider then refuses, or whose outcome is unknown, is not given back.
  const reserveSend = (actor: string) => {
    const daily = sendLimit(actor)
    if (daily === undefined) return null
    // One reading of the clock, so the check and the count fall on the same UTC day even at midnight.
    const day = sendDay()
    if (sendsUsed(actor, day) >= daily) return false
    run(
      'INSERT INTO send_usage VALUES(?,?,1) ON CONFLICT(actor,day) DO UPDATE SET used=used+1',
      actor,
      day,
    )
    return true
  }
  const embeddingOffer = embeddingModels()
  type GrantTerms = {
    label: string
    connection_id: string
    // Stated by a bundle line, which is written before the service account is chosen.
    provider?: string
    operations: string[]
    hours: number
    model_lease?: z.infer<typeof modelLease>
    draft_limit?: number
    send_limit?: number
    call_budget?: number
  }
  // Operations whose approval the owner may give once, for a number of calls, when giving the access. Nothing that
  // publishes or sends is here: each of those is read and approved as it is.
  const budgetOperations: ReadonlySet<string> = new Set([
    'gemini.image.generate',
    'gemini.image.edit',
    secretRevealOperation,
  ])
  // What a service can be asked for. A single grant and each line of a bundle pass the same checks.
  function checkTerms(
    provider: string,
    b: Pick<GrantTerms, 'operations' | 'model_lease' | 'draft_limit' | 'send_limit'>,
  ) {
    if (b.operations.some((op) => !providers[provider].actions.some((a) => a.id === op)))
      fail(422, 'Invalid agent access')
    if (b.send_limit !== undefined && !b.operations.some((op) => whatsappSends.includes(op)))
      fail(422, 'A send limit needs a WhatsApp send operation')
    // One purpose per grant: a key is either used through the broker or handed to a host, never both.
    if (b.operations.includes(secretRevealOperation) && b.operations.includes(secretCallOperation))
      fail(422, 'An agent access may name a reveal or a call, not both')
    if (
      b.draft_limit &&
      !b.operations.some((x) =>
        [
          'loops.newsletter.create_campaign',
          'hubspot.newsletter.update_draft',
          'loops.newsletter.update_email_message',
          // A standing allowance for reveals: off unless the owner sets it on this grant, with a passkey.
          secretRevealOperation,
        ].includes(x),
      )
    )
      fail(403, 'Owner and unsent draft operation required')
    if (b.model_lease) {
      if (
        !['openai', 'openrouter', 'moonshot', 'nebius', 'remote_gateway'].includes(provider) ||
        !b.operations.includes(provider + '.chat')
      )
        fail(422, 'Model lease requires a chat operation')
      // A budget no route could ever spend is refused now: an input-only tariff pays only for a model this broker offers
      // for embeddings, on a provider that has them, and such a model there takes no other tariff.
      const embeds = embeddingProviders.includes(provider) && embeddingOffer.has(b.model_lease.model)
      if (b.model_lease.tariff && (b.model_lease.tariff.kind === 'embedding') !== embeds)
        fail(
          422,
          embeds
            ? 'This model is offered for embeddings: its budget takes an input-only price'
            : 'An input-only price is for a model offered for embeddings',
        )
      if (b.model_lease.add_missing_limit && embeds)
        fail(422, 'An embeddings model has no reply length to limit')
    }
  }
  // Every check and row of a new grant. The caller holds the transaction, so a refusal leaves nothing behind.
  function createGrant(s: Principal, b: GrantTerms) {
    const t = s.tenant,
      c = conn(t, b.connection_id)
    if (!available(c.id, profileId(s))) fail(404, 'Connection unavailable')
    if (!c.active) fail(422, 'Invalid agent access')
    if (b.provider !== undefined && c.provider !== b.provider)
      fail(422, 'The chosen service account belongs to a different service')
    checkTerms(c.provider, b)
    const g = 'dev_' + randomUUID(),
      expires = Math.min(now() + b.hours * 3600000, accessDeadline(c.id, profileId(s)))
    run(
      'INSERT INTO grants VALUES(?,?,?,?,?,?,NULL,NULL,0,1)',
      g,
      t,
      b.label,
      c.id,
      JSON.stringify(b.operations),
      expires,
    )
    run('INSERT INTO grant_issuers VALUES(?,?)', g, profileId(s))
    if (b.call_budget) {
      if (s.role !== 'owner') fail(403, 'Only the owner sets a number of calls without asking')
      if (!b.operations.some((op) => budgetOperations.has(op)))
        fail(422, 'A number of calls without asking is for image operations or revealing a stored key')
      run('INSERT INTO call_budgets VALUES(?,?,0)', g, b.call_budget)
    }
    if (b.draft_limit) {
      if (s.role !== 'owner') fail(403, 'Owner and unsent draft operation required')
      run('INSERT INTO draft_limits VALUES(?,?,?)', g, b.draft_limit, expires)
    }
    if (b.send_limit !== undefined)
      run('INSERT INTO send_limits VALUES(?,?,?)', g, b.send_limit, expires)
    if (b.model_lease) {
      if (b.model_lease.tariff) meter.configure(g, b.model_lease.tariff)
      run(
        'INSERT INTO model_leases VALUES(?,?,?,?)',
        g,
        b.model_lease.model,
        b.model_lease.max_tokens,
        b.model_lease.calls,
      )
      if (b.model_lease.add_missing_limit) run('INSERT INTO model_lease_defaults VALUES(?)', g)
    }
    return { id: g, expires }
  }
  // Ties a new grant to a waiting request from an enrolled host. A request that a bundle made is taken only by that
  // bundle's approval.
  function bindHost(t: string, g: string, request: string, bundle = '') {
    const pair =
      get(
        "SELECT p.id,p.label,h.id AS host FROM pairs p JOIN host_pairs hp ON hp.pair=p.id JOIN cli_hosts h ON h.id=hp.host WHERE p.id=? AND h.tenant=? AND h.revoked=0 AND p.grant_id IS NULL AND p.expires>? AND COALESCE((SELECT bundle FROM bundle_lines WHERE pair=p.id),'')=?",
        request,
        t,
        now(),
        bundle,
      ) ?? fail(403, 'Choose a pending request from an approved host')
    run('UPDATE pairs SET grant_id=? WHERE id=?', g, pair.id)
    run('INSERT INTO host_grants VALUES(?,?)', g, pair.host)
  }
  bundles(api, db, {
    origin,
    canonical,
    host: hostAccess.identity,
    session,
    actor,
    event,
    tx,
    providerName: (provider) =>
      Object.hasOwn(providers, provider) ? providers[provider].name : undefined,
    checkTerms,
    accounts: (s, provider) =>
      all(
        'SELECT id,label,identity FROM connections WHERE tenant=? AND provider=? AND active=1 ORDER BY label',
        s.tenant,
        provider,
      )
        .filter((c) => available(c.id, profileId(s)))
        .map((c) => ({ id: String(c.id), label: String(c.label), identity: String(c.identity) })),
    createGrant,
    bindHost,
  })
  const keyDeposits = deposits(api, db, {
    origin,
    host: hostAccess.identity,
    session,
    actor,
    event,
    tx,
    seal,
    open,
    writable: () => update.phase() === 'serving' && !draining,
    providerName: (provider) =>
      Object.hasOwn(providers, provider) ? providers[provider].name : undefined,
    checkSecret: (provider, secret) => {
      if (/[\x00-\x1f\x7f]/.test(secret) || secret !== secret.trim())
        fail(422, 'The key holds spaces or control characters: check the file it came from')
      if (provider === 'google_gemini' && !/^[\x21-\x7e]{1,300}$/.test(secret))
        fail(422, 'The key does not have the shape Gemini uses')
      if (provider === 'twilio' && !/^AC[0-9a-f]{32}:[^:]+$/i.test(secret))
        fail(422, 'Give the Twilio account SID and auth token as SID:token')
      if (provider === 'supabase_data') {
        let auth: { project?: unknown; key?: unknown } | undefined
        try {
          auth = JSON.parse(secret)
        } catch {
          auth = undefined
        }
        if (typeof auth?.project !== 'string' || typeof auth?.key !== 'string')
          fail(422, 'Give the Supabase project and key as JSON')
      }
    },
    createConnection: (s, d) => {
      const c = 'con_' + randomUUID()
      storeConnection(s, c, { ...d, ownership: 'organization' }, seal(d.secret, c))
      return c
    },
  })
  const mcp = remoteMcp(api, db, {
    origin,
    // Resolved and checked at the moment of sending, like a stored-key call; a test's transport is used after the check.
    outbound: async (url, init) => {
      const target = await vetDestination(url.hostname, resolveHost, egressHosts, ownAddresses())
      return (transport === fetch ? pinnedFetch(target) : transport)(url, init)
    },
    session,
    seal,
    open,
    event,
    tx,
    version: releasePackage.version,
    grant,
    paused: (tenant) => !!get('SELECT paused FROM stops WHERE tenant=?', tenant)?.paused,
  })
  httpApis(api, db, { session, seal, event, tx })
  const apiCalls = httpApiCalls(api, db, {
    session,
    seal,
    open,
    event,
    tx,
    grant,
    paused: (tenant) => !!get('SELECT paused FROM stops WHERE tenant=?', tenant)?.paused,
    // Resolved and checked at the moment of sending, like a stored-key call; a test's transport is used after the check.
    outbound: async (url, init, still) => {
      const target = await vetDestination(url.hostname, resolveHost, egressHosts, ownAddresses())
      still()
      return (transport === fetch ? pinnedFetch(target) : transport)(url, init)
    },
  })
  const keyAccess = secretAccess(api, db, {
    origin,
    host: hostAccess.identity,
    session,
    actor,
    event,
    tx,
    open,
    paused: (tenant) => !!get('SELECT paused FROM stops WHERE tenant=?', tenant)?.paused,
  })
  const notifications = activityFeed(api, db, {
    owner: (r) => {
      const s = session(r)
      if (s.role !== 'owner') fail(403, 'Owner required')
      return s.tenant
    },
    event,
    tx,
    waiting: (tenant) => {
      // The owner, with no session: what a workspace's owner may answer.
      const owner = { tenant, role: 'owner', token: '' } as unknown as Principal
      const name = (table: 'grants' | 'connections', id: unknown, otherwise: string) =>
        String(get('SELECT label FROM ' + table + ' WHERE id=? AND tenant=?', String(id), tenant)?.label ?? otherwise)
      const pairs = pairing(tenant)
      const list: Waiting[] = [
        ...pairs.map((p) => ({ kind: 'approval' as const, key: ['access', String(p.id)], title: p.label + ' asks for access', at: Number(p.expires) - pairLimits.hostLifetimeMs })),
        ...hostAccess.returning(tenant).map((h) => ({ kind: 'approval' as const, key: ['computer', String(h.id)], title: h.label + ' asks to connect again', at: Number(h.expires) - hostRequestMs })),
        ...keyDeposits.waiting(tenant).map((d) => ({ kind: 'approval' as const, key: ['deposit', d.id], title: (d.host.label || 'A computer') + ' asks to add a ' + d.provider_name + ' key', at: Date.parse(d.created_at) })),
        ...keyAccess.waiting(tenant).map((k) => ({ kind: 'approval' as const, key: ['key', k.id], title: k.agent + ' asks to use a key', at: Date.parse(k.created_at) })),
        ...mcp.asks(tenant).map((a) => ({ kind: 'approval' as const, key: ['service', String(a.grant_id), String(a.server_id), Number(a.created)], title: a.agent + ' asks to use ' + a.server, at: Number(a.created) })),
        ...mcp.budgetAsks(tenant).map((a: any) => ({ kind: 'budget' as const, key: ['budget', String(a.grant_id), String(a.server_id), Number(a.created)], title: a.agent + ' asks for budget on ' + a.server, at: Number(a.created) })),
        ...mcp.pending(tenant).map((c: any) => ({ kind: 'approval' as const, key: ['call', c.id], title: c.agent + ' asks to call ' + c.server, at: Number(c.created) })),
        ...apiCalls.pending(tenant).map((c) => ({ kind: 'approval' as const, key: ['call', c.id], title: c.agent + ' asks to call ' + c.api, at: Number(c.created) })),
        ...pendingRuns(owner).map((x) => ({ kind: 'approval' as const, key: ['write', String(x.id)], title: name('grants', x.actor, 'An agent') + ' asks to write to ' + name('connections', x.conn, 'a service'), at: Number(x.created) })),
      ]
      return { list, truncated: pairs.length === 100 }
    },
  })
  endActivityStreams = notifications.end
  api.post('/admin/grants', async (r) => {
    const s = session(r),
      t = s.tenant,
      b = z
        .object({
          label: name,
          connection_id: name,
          operations: z.array(name).min(1),
          hours: z.number().int().min(1).max(720),
          user_code: name.optional(),
          enrollment: z.boolean().optional(),
          host_request: z.string().uuid().optional(),
          model_lease: modelLease.optional(),
          draft_limit: z.number().int().min(1).max(100).optional(),
          send_limit: z.number().int().min(0).max(1000).optional(),
          call_budget: z.number().int().min(1).max(1000).optional(),
        })
        .parse(r.body)
    return tx(() => {
      const { id: g, expires } = createGrant(s, b)
      if (b.host_request || hostAccess.managed(t)) {
        bindHost(t, g, b.host_request || '')
        event(t, 'Access granted', g)
        return { device_id: g }
      }
      event(t, 'Access granted', g)
      if (b.enrollment && !b.user_code) {
        const ticket = opaque()
        const until = Math.min(now() + 600000, expires)
        run('DELETE FROM pairs WHERE expires<=?', now())
        run(
          'INSERT INTO pairs VALUES(?,?,?,?,?,?)',
          randomUUID(),
          digest(ticket),
          digest(opaque()),
          b.label,
          until,
          g,
        )
        return { enrollment_token: ticket, device_id: g, expires_at: iso(until) }
      }
      if (b.user_code) {
        if (
          !run(
            'UPDATE pairs SET grant_id=? WHERE user_code=? AND expires>? AND grant_id IS NULL AND id NOT IN (SELECT pair FROM host_pairs)',
            g,
            digest(b.user_code.toUpperCase()),
            now(),
          ).changes
        )
          fail(404, 'Pairing code unavailable')
        return { device_id: g }
      }
      return issue({ id: g, expires })
    })
  })
  db.exec(
    'CREATE TABLE IF NOT EXISTS pair_receipts(code TEXT PRIMARY KEY, attempt TEXT NOT NULL, grant_id TEXT NOT NULL, expires INTEGER NOT NULL, sealed TEXT NOT NULL);CREATE INDEX IF NOT EXISTS receipt_expiry ON pair_receipts(expires)',
  )
  api.post('/v1/device/token', async (r, reply) => {
    const code = z.object({ device_code: name }).parse(r.body).device_code
    const attempt = z.string().uuid().optional().parse(r.headers['idempotency-key'])
    return tx(() => {
      run('DELETE FROM pair_receipts WHERE expires<=?', now())
      const fingerprint = digest(code)
      if (attempt) {
        const receipt = get(
          'SELECT * FROM pair_receipts WHERE code=? AND attempt=?',
          fingerprint,
          digest(attempt),
        )
        if (receipt) {
          const g =
            get(
              'SELECT * FROM grants WHERE id=? AND active=1 AND expires>? AND access_until>?',
              receipt.grant_id,
              now(),
              now(),
            ) ?? fail(403, 'Agent access unavailable')
          hostAccess.bound(r, g.id, g.tenant)
          checkIssuer(g)
          const result = open(receipt.sealed, 'pair-receipt/' + fingerprint)
          if (digest(result.access_token) !== g.access) fail(403, 'Agent access unavailable')
          return result
        }
      }
      const p =
        get('SELECT * FROM pairs WHERE code=? AND expires>?', digest(code), now()) ??
        fail(400, 'Expired pairing')
      const hostPair = get('SELECT host FROM host_pairs WHERE pair=?', p.id)
      if (hostPair && hostAccess.identity(r)?.id !== hostPair.host)
        fail(403, 'Requesting host required')
      if (!p.grant_id) {
        reply.code(428)
        return { code: 'authorization_pending' }
      }
      const g =
        get('SELECT * FROM grants WHERE id=? AND active=1 AND expires>?', p.grant_id, now()) ??
        fail(403, 'Agent access unavailable')
      hostAccess.bound(r, g.id, g.tenant)
      checkIssuer(g)
      run('DELETE FROM pairs WHERE id=?', p.id)
      actor(g.id)
      event(g.tenant, 'CLI connected', g.id)
      const result = issue(g)
      if (attempt)
        run(
          'INSERT INTO pair_receipts VALUES(?,?,?,?,?)',
          fingerprint,
          digest(attempt),
          g.id,
          Math.min(p.expires, now() + 60000),
          seal(result, 'pair-receipt/' + fingerprint),
        )
      return result
    })
  })
  api.post('/v1/device/token/refresh', async (r) => {
    const b = z.object({ refresh_token: name }).parse(r.body)
    return tx(() => {
      const g =
        get(
          'SELECT * FROM grants WHERE refresh=? AND active=1 AND expires>?',
          digest(b.refresh_token),
          now(),
        ) ?? fail(401, 'Refresh expired')
      hostAccess.bound(r, g.id, g.tenant)
      checkIssuer(g)
      return issue(g)
    })
  })
  api.post('/v1/device/revoke', async (r, reply) => {
    const g = grant(r)
    tx(() => {
      run('UPDATE grants SET active=0 WHERE id=?', g.id)
      event(g.tenant, 'Access revoked', g.id)
    })
    return reply.code(204).send()
  })
  api.delete('/admin/grants/:id', async (r) => {
    const t = session(r).tenant
    const g =
      get('SELECT * FROM grants WHERE id=? AND tenant=?', id(r), t) ??
      fail(404, 'Agent access unavailable')
    if (!grantManager(session(r), g)) fail(403, 'Agent access unavailable')
    tx(() => {
      if (!run('UPDATE grants SET active=0 WHERE id=? AND tenant=?', id(r), t).changes)
        fail(404, 'Agent access unavailable')
      event(t, 'Access revoked', id(r))
    })
    return { ok: true }
  })
  api.post('/admin/approvals/:id', async (r) => {
    const t = session(r).tenant,
      { approve, shown_manifest_sha256 } = z
        .object({
          approve: z.boolean(),
          shown_manifest_sha256: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .strict()
        .parse(r.body)
    const result = tx(() => {
      const pending =
        get('SELECT conn,op,preview FROM runs WHERE id=? AND tenant=?', id(r), t) ??
        fail(409, 'Approval unavailable')
      own(r, pending.conn)
      if (
        approve &&
        pending.op === 'linkedin.post' &&
        open(pending.preview, id(r) + '/preview').commentary_format !== linkedinLiteralFormat
      )
        fail(409, 'Submit a new LinkedIn request for approval')
      const batch = get('SELECT * FROM batches WHERE tenant=? AND approval=?', t, id(r))
      if (batch) {
        const view = batchView(db, batch)
        if (view.manifest_sha256 !== shown_manifest_sha256) fail(409, 'Batch manifest changed')
        if (view.state !== 'pending') fail(409, 'Batch approval unavailable')
        if (approve) {
          const live = conn(t, batch.conn),
            m = JSON.parse(batch.manifest)
          const resources = JSON.parse(
            get('SELECT labels FROM resources WHERE conn=?', batch.conn)?.labels ?? '[]',
          )
          if (!live.active || live.revision !== batch.revision || !resources.includes(m.list_id))
            fail(409, 'Batch connection changed')
          checkDispatch(t, live.provider, 'loops.contacts.import_chunk')
        }
      }
      if (infrastructure) {
        const decision = approve ? 2 : 3
        const changed = run(
          "UPDATE engine_jobs SET ready=? WHERE kind='approval' AND ref=? AND ready=0",
          decision,
          id(r),
        )
        if (!changed.changes) fail(409, 'Approval already decided')
        event(t, approve ? 'Request approved' : 'Request denied', id(r))
        return { ok: true }
      }
      if (
        !run(
          "UPDATE runs SET state=? WHERE tenant=? AND id=? AND state='pending'",
          approve ? 'approved' : 'denied',
          t,
          id(r),
        ).changes
      )
        fail(409, 'Approval unavailable')
      const decided = run(
        "UPDATE batches SET state=? WHERE approval=? AND state='pending'",
        approve ? 'approved' : 'denied',
        id(r),
      )
      if (decided.changes) run('INSERT OR IGNORE INTO batch_decisions VALUES(?,?)', id(r), now())
      event(t, approve ? 'Request approved' : 'Request denied', id(r))
      return { ok: true }
    })
    if (infrastructure) {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (!get("SELECT 1 FROM engine_jobs WHERE kind='approval' AND ref=?", id(r))) return result
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      return { ok: true, pending: true }
    }
    return result
  })
  const fenced = (r: FastifyRequest) =>
    String(r.headers['openpassword-capabilities'] ?? '')
      .split(',')
      .map((x) => x.trim())
      .includes('expected-binding')
  api.post('/v1/connections/:id/availability', async (r) => {
    const g = grant(r)
    if (id(r) !== g.connection_id) fail(404, 'Connection unavailable')
    const c = conn(g.tenant, g.connection_id),
      b = z
        .object({
          requirement: z.object({ service: name, operations: z.array(name).min(1) }).passthrough(),
          profile: z.enum(['hosted', 'governed']),
          resource_id: name.optional(),
        })
        .strict()
        .parse(r.body)
    const ops: string[] = JSON.parse(g.ops),
      resources: string[] = JSON.parse(
        get('SELECT labels FROM resources WHERE conn=?', c.id)?.labels || '[]',
      ),
      observed = now()
    const fact = (dimension: string, state: string, blockers: string[] = []) => ({
      dimension,
      state,
      blockers,
      revision: String(c.revision),
      observed_at: iso(observed),
      fresh_until: iso(observed + 10000),
    })
    const allowed = b.requirement.operations.every((op) => ops.includes(op))
    return {
      requirement: b.requirement,
      profile: b.profile,
      connection: { value: c.id },
      revision: String(c.revision),
      facts: [
        fact(
          'implementation',
          b.requirement.operations.every((op) =>
            providers[c.provider].actions.some((a) => a.id === op),
          )
            ? 'satisfied'
            : 'blocked',
        ),
        fact('consent', allowed ? 'satisfied' : 'blocked', allowed ? [] : ['consent_required']),
        fact(
          'resource_binding',
          b.resource_id ? (resources.includes(b.resource_id) ? 'satisfied' : 'blocked') : 'unknown',
        ),
        fact('provider_health', 'unknown'),
      ],
    }
  })
  api.get('/v1/connections', async (r) => {
    const g = grant(r),
      c = conn(g.tenant, g.connection_id)
    return [
      {
        connection_id: c.id,
        provider: c.provider,
        external_identity: deviceIdentity(g, c),
        label: c.label,
        status: c.active ? 'active' : 'revoked',
        operations: JSON.parse(g.ops),
        resources: JSON.parse(
          get('SELECT labels FROM resources WHERE conn=?', c.id)?.labels || '[]',
        ),
        ...(fenced(r) ? { connection_revision: String(c.revision) } : {}),
      },
    ]
  })
  api.get('/v1/approvals', async (r) => {
    const g = grant(r),
      c = conn(g.tenant, g.connection_id),
      { key } = z.object({ key: z.string().min(1).max(200).optional() }).strict().parse(r.query)
    return approvalLines(
      db,
      { tenant: g.tenant, actor: g.id, connection: c.id, revision: Number(c.revision) },
      key,
    )
  })
  api.get('/v1/models', async (r) => {
    const g = grant(r),
      lease = get('SELECT * FROM model_leases WHERE grant_id=? AND remaining>0', g.id)
    return {
      object: 'list',
      data: lease
        ? [{ id: lease.model, object: 'model', owned_by: conn(g.tenant, g.connection_id).provider }]
        : [],
    }
  })
  // The model routes keep the bytes they were sent, since some requests are forwarded in them. They are parsed as
  // everywhere else.
  const bodies = new WeakMap<FastifyRequest, Buffer>()
  api.register(async (scope) => {
    const parse = scope.getDefaultJsonParser('error', 'error')
    scope.removeContentTypeParser('application/json')
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (r, body, done) => {
      bodies.set(r, body as Buffer)
      parse(r, String(body), done)
    })
    scope.post('/v1/chat/completions', { bodyLimit: chatLimits.bytes }, (r, reply) => chatCompletions(r, reply))
    // The Anthropic Messages API, translated onto the chat route (server/messages.ts).
    scope.post('/v1/messages', { bodyLimit: chatLimits.bytes }, (r, reply) => chatCompletions(r, reply, true))
    scope.post('/v1/embeddings', { bodyLimit: embeddingLimits.bytes }, createEmbeddings)
  })
  const admitModel = admissionWriter(db)
  async function createEmbeddings(r: FastifyRequest, reply: import('fastify').FastifyReply) {
    const reservation = await admitModel(
      () => {
        if (reply.raw.destroyed) fail(499, 'Request closed')
        return grant(r)
      },
      (g) => {
        const c = conn(g.tenant, g.connection_id),
          b = embeddings.parse(r.body)
        if (
          !c.active ||
          !embeddingProviders.includes(c.provider) ||
          !JSON.parse(g.ops).includes(c.provider + '.chat')
        )
          fail(403, 'Agent access to models required')
        const length = embeddingOffer.get(b.model)
        if (length === undefined) fail(403, 'Model is not offered for embeddings')
        // One entry for each vector asked for: texts, or arrays of token ids, whose count is then known exactly.
        const list: unknown[] = typeof b.input === 'string' ? [b.input] : b.input
        const arrays =
          typeof list[0] === 'string'
            ? undefined
            : typeof list[0] === 'number'
              ? [list as number[]]
              : (list as number[][])
        const texts = arrays ? [] : (list as string[])
        const wanted = (arrays ?? texts).length,
          tokens = arrays?.reduce((n, x) => n + x.length, 0) ?? 0
        if (
          wanted > embeddingLimits.items ||
          texts.some((x) => x.length > embeddingLimits.item) ||
          texts.reduce((n, x) => n + x.length, 0) > embeddingLimits.chars ||
          arrays?.some((x) => x.length > embeddingLimits.itemTokens) ||
          tokens > embeddingLimits.tokens
        )
          fail(413, 'Embedding input is too large')
        checkDispatch(g.tenant, c.provider, c.provider + '.chat')
        if (update.phase() !== 'serving') return null
        const key =
          r.headers['idempotency-key'] === undefined
            ? randomUUID()
            : name.parse(r.headers['idempotency-key'])
        const ex = 'exec_' + randomUUID(),
          op = c.provider + '.embeddings'
        // The provider is sent the caller's own bytes. With no format named, it answers in floats.
        const wire = exactText(bodies.get(r), b, canonical)
        if (get('SELECT id FROM runs WHERE actor=? AND conn=? AND idem=?', g.id, c.id, key))
          fail(409, 'Model request already claimed')
        // Reserved before the provider is asked, from the size of the input; settled on the tokens it reports.
        if (arrays) meter.claimEmbedding(g.id, ex, tokens, 0)
        else meter.claimEmbedding(g.id, ex, Buffer.byteLength(texts.join('')), texts.length)
        if (
          !run(
            'UPDATE model_leases SET remaining=remaining-1 WHERE grant_id=? AND model=? AND remaining>0',
            g.id,
            b.model,
          ).changes
        )
          fail(403, 'Model lease exhausted or out of scope')
        run(
          "INSERT INTO runs VALUES(?,?,?,?,?,?,?,?, 'running',?,NULL,?)",
          ex,
          g.tenant,
          g.id,
          c.id,
          op,
          key,
          digest(canonical(b)),
          c.revision,
          seal({}, ex + '/preview'),
          now(),
        )
        event(g.tenant, 'Model request claimed', ex)
        return { g, c, b, length, wanted, ex, op, wire }
      },
      bodies.get(r)?.byteLength,
    )
    if (!reservation) return refuseUpdating(reply, 'broker_updating')
    const { g, c, b, length, wanted, ex, op, wire } = reservation
    const abort = new AbortController()
    const onClose = () => abort.abort()
    reply.raw.once('close', onClose)
    let status: number | null = null,
      recorded = false,
      cut = false,
      refused = false,
      // Once the request may have reached the provider, what was reserved is spent until the provider says otherwise.
      dispatched = false
    // Once, into the vault or, after this broker has given it up, into a file for the next one.
    function finish(state: Settlement['outcome'], usage?: unknown) {
      reply.raw.removeListener('close', onClose)
      if (recorded) return
      const value = { execution: ex, outcome: state, status, usage }
      if (files && update.phase() === 'released') files.settle(value)
      else settle(g.tenant, op, value)
      recorded = true
      update.calls.delete(ex)
    }
    // The provider did not serve the request: nothing is owed, and the reservation comes back whole.
    function refund() {
      reply.raw.removeListener('close', onClose)
      if (recorded) return
      if (files && update.phase() === 'released')
        files.settle({ execution: ex, outcome: 'ambiguous', status, usage: undefined })
      else
        tx(() => {
          usageLedger.finish(ex, 'failed_safe', undefined, status)
          meter.refund(ex)
          run("UPDATE runs SET state='failed_safe' WHERE id=?", ex)
          event(g.tenant, op + ' · refunded', ex)
        })
      recorded = true
      update.calls.delete(ex)
    }
    update.calls.set(ex, {
      cut() {
        cut = true
        try {
          // A request that never went out costs nothing; one that did stays held.
          if (dispatched) finish('ambiguous')
          else refund()
        } finally {
          abort.abort()
        }
      },
    })
    try {
      if (reply.raw.destroyed) fail(499, 'Request closed')
      const secret = await credential(c)
      if (reply.raw.destroyed || abort.signal.aborted) fail(499, 'Request closed')
      grant(r)
      checkDispatch(g.tenant, c.provider, c.provider + '.chat')
      if (conn(g.tenant, c.id).revision !== c.revision) fail(409, 'Connection changed')
      attribute(g, c, op, ex, b.model)
      // The key goes in this header only.
      dispatched = true
      const pending = send(providers[c.provider].origin + '/embeddings', {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
        body: wire,
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(120000)]),
      })
      update.sent.add(r)
      const response = await pending
      status = response.status
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        refused = true
        // Only these answers say the request was turned away unprocessed: invalid, not authorized, not permitted, unknown
        // model, not valid for the schema, over a rate or quota. Any other status, a 4xx included, may have been billed.
        if ([400, 401, 403, 404, 422, 429].includes(response.status)) refund()
        else finish('ambiguous')
        throw Error('Provider refused')
      }
      const reader = response.body.getReader(),
        chunks: Buffer[] = []
      let size = 0
      for (;;) {
        const v = await reader.read()
        if (v.done) break
        size += v.value.length
        if (size > 8388608) {
          await reader.cancel()
          throw Error('Embedding response too large')
        }
        chunks.push(Buffer.from(v.value))
      }
      grant(r)
      checkDispatch(g.tenant, c.provider, c.provider + '.chat')
      const live = conn(g.tenant, c.id)
      if (!live.active || live.revision !== c.revision) fail(409, 'Connection changed')
      const raw = JSON.parse(Buffer.concat(chunks).toString())
      const count = z.object({
        prompt_tokens: z.number().int().nonnegative(),
        total_tokens: z.number().int().nonnegative(),
      })
      const used = count.safeParse(raw?.usage)
      const vectors = z
        .array(
          z.object({
            index: z.number().int().nonnegative(),
            embedding: vector(length!, b.encoding_format ?? 'float'),
          }),
        )
        .length(wanted)
        .safeParse(raw?.data)
      const ordered = vectors.success ? [...vectors.data].sort((x, y) => x.index - y.index) : []
      if (!vectors.success || !used.success || ordered.some((v, i) => v.index !== i)) {
        // What came back is not what was asked for. Nothing is returned or kept. What the provider says it used is
        // charged; without a count the spend is unknown, and what was reserved stays held.
        refused = true
        if (used.success)
          finish('confirmed', { prompt_tokens: used.data.prompt_tokens, completion_tokens: 0 })
        else finish('ambiguous')
        throw Error('Unexpected embedding response')
      }
      finish('confirmed', { prompt_tokens: used.data.prompt_tokens, completion_tokens: 0 })
      return {
        object: 'list',
        data: ordered.map((v) => ({ object: 'embedding', index: v.index, embedding: v.embedding })),
        model: b.model,
        usage: { prompt_tokens: used.data.prompt_tokens, total_tokens: used.data.total_tokens },
      }
    } catch {
      abort.abort()
      // Nothing was sent: nothing is owed, and the reservation comes back. After that it is held.
      if (dispatched) finish('ambiguous')
      else refund()
      if (cut) return refuseUpdating(reply, 'broker_update_interrupted')
      return fail(
        502,
        refused ? 'Embedding provider refused the request' : 'Model call outcome uncertain',
      )
    }
  }
  // `shape`, for a front door that speaks another API: it turns the finished reply, or the event stream, into that API's own.
  // The lease, budget, approval and audit rules are the chat route's, because it is the chat route that runs.
  type ChatShape = {
    result(reply: unknown): unknown
    stream(events: AsyncIterable<Buffer>): AsyncIterable<Buffer>
  }
  async function chatCompletions(
    r: FastifyRequest,
    reply: import('fastify').FastifyReply,
    messages = false,
  ) {
    const reservation = await admitModel(
      () => {
        if (reply.raw.destroyed) fail(499, 'Request closed')
        return grant(r)
      },
      (g) => {
        // Verify the original host proof before translating the messages body.
        let shape: ChatShape | undefined
        if (messages) {
          const asked = r.body as { model?: unknown }
          const translated = messagesToChat(r.body)
          r.body = translated
          bodies.set(r, Buffer.from(JSON.stringify(translated)))
          const model = String(asked.model)
          shape = {
            result: (done) => chatToMessage(done, model),
            stream: (events) => chatToMessageStream(events, model),
          }
        }
        const c = conn(g.tenant, g.connection_id),
          b = chat.parse(r.body)
        if (!c.active || !JSON.parse(g.ops).includes(c.provider + '.chat'))
          fail(403, 'Agent access to models required')
        const remoteModel = c.provider === 'remote_gateway'
        if (
          remoteModel &&
          (!remote ||
            get('SELECT origin FROM model_custodians WHERE connection=?', c.id)?.origin !== remote)
        )
          fail(403, 'Model custodian binding changed')
        checkDispatch(g.tenant, c.provider, c.provider + '.chat')
        // A broker that is releasing starts no model call: nothing is claimed, so the caller can simply send it again.
        if (update.phase() !== 'serving') return null
        const key =
          r.headers['idempotency-key'] === undefined
            ? randomUUID()
            : name.parse(r.headers['idempotency-key'])
        const ex = 'exec_' + randomUUID(),
          op = c.provider + '.chat'
        // The bound on what the model may write: one of two fields, never both. It is held to the lease and reserved
        // against the budget the same way whichever field carries it.
        if (b.max_tokens !== undefined && b.max_completion_tokens !== undefined)
          fail(422, 'Give max_tokens or max_completion_tokens, not both')
        const stated = b.max_completion_tokens ?? b.max_tokens
        // A request that states no bound is refused, unless the grant says to use its own limit.
        const setting = get(
          'SELECT l.max_tokens FROM model_leases l JOIN model_lease_defaults d ON d.grant_id=l.grant_id WHERE l.grant_id=?',
          g.id,
        )
        const added = stated === undefined && setting ? Number(setting.max_tokens) : undefined
        const bound = stated ?? added
        if (bound === undefined) fail(422, 'max_tokens or max_completion_tokens is required')
        if (
          (b.reasoning_effort !== undefined || b.max_completion_tokens !== undefined) &&
          !reasoningProviders.includes(c.provider)
        )
          fail(
            422,
            'reasoning_effort and max_completion_tokens are not available for this provider',
          )
        if (b.response_format !== undefined && !reasoningProviders.includes(c.provider))
          fail(422, 'response_format is not available for this provider')
        const addedAs = completionLimitProviders.includes(c.provider)
          ? 'max_completion_tokens'
          : 'max_tokens'
        // The request as it was read, with the added bound and nothing else changed.
        const outgoing =
          added === undefined
            ? b
            : addedAs === 'max_completion_tokens'
              ? { ...b, max_completion_tokens: added }
              : { ...b, max_tokens: added }
        // A spending limit is settled from the usage the provider reports, so on such a grant it cannot be turned off.
        if (
          b.stream_options?.include_usage === false &&
          get('SELECT 1 FROM model_budgets WHERE grant_id=?', g.id)
        )
          fail(
            422,
            'On agent access with a spending limit, leave include_usage out or make it true',
          )
        // A streamed reply is asked to end with its usage, unless the caller has already said.
        const askUsage = b.stream && !remoteModel && b.stream_options === undefined
        // What goes to the provider. On a grant with the length-limit setting, for a request with a response format, and
        // for a streamed request that asks for its usage, it is the caller's own bytes, with at most the missing members put
        // in: the added bound, and the request for usage. Every other request is sent as the broker writes what it read.
        const verbatim =
          !remoteModel &&
          (!!setting || b.response_format !== undefined || b.stream_options?.include_usage === true)
        let wire: string
        if (verbatim) {
          wire = exactText(bodies.get(r), b, canonical, { stream: false })
          if (added !== undefined) wire = withMember(wire, addedAs, added)
          if (askUsage) wire = withMember(wire, 'stream_options', { include_usage: true })
        } else
          wire = JSON.stringify(
            askUsage ? { ...outgoing, stream_options: { include_usage: true } } : outgoing,
          )
        // Reserved from at least the bytes sent, and never from less than the plain writing of what was read.
        const size = Math.max(Buffer.byteLength(canonical(outgoing)), Buffer.byteLength(wire))

        if (get('SELECT id FROM runs WHERE actor=? AND conn=? AND idem=?', g.id, c.id, key))
          fail(409, 'Model request already claimed')
        if (embeddingOffer.has(b.model)) fail(403, 'Use the embeddings route for this model')
        meter.claim(
          g.id,
          ex,
          { messages: b.messages, max_tokens: bound! },
          size,
          // Only where this route takes the field from a caller is it relied on to include reasoning; elsewhere the
          // tariff's allowance for reasoning is reserved on top.
          outgoing.max_completion_tokens !== undefined && reasoningProviders.includes(c.provider),
        )
        if (
          !run(
            'UPDATE model_leases SET remaining=remaining-1 WHERE grant_id=? AND model=? AND max_tokens>=? AND remaining>0',
            g.id,
            b.model,
            bound!,
          ).changes
        )
          fail(403, 'Model lease exhausted or out of scope')
        run(
          "INSERT INTO runs VALUES(?,?,?,?,?,?,?,?, 'running',?,NULL,?)",
          ex,
          g.tenant,
          g.id,
          c.id,
          op,
          key,
          // The digest is of what the caller asked; an added bound is recorded beside the call.
          digest(canonical(b)),
          c.revision,
          seal({}, ex + '/preview'),
          now(),
        )
        if (added !== undefined) usageLedger.limitAdded(ex, added)
        event(g.tenant, 'Model request claimed' + usageLedger.limitNote(ex), ex)
        return { g, c, b, ex, op, wire, shape }
      },
      bodies.get(r)?.byteLength,
    )
    if (!reservation) return refuseUpdating(reply, 'broker_updating')
    const { g, c, b, ex, op, wire, shape } = reservation
    function authorizeResult() {
      grant(r)
      checkDispatch(g.tenant, c.provider, c.provider + '.chat')
      const live = conn(g.tenant, c.id)
      if (!live.active || live.revision !== c.revision) fail(409, 'Connection changed')
    }
    const abort = new AbortController()
    const onClose = () => abort.abort()
    reply.raw.once('close', onClose)
    let status: number | null = null,
      received: StreamUsage | undefined,
      recorded = false,
      cut = false,
      // Once the request may have reached the provider, what was reserved is spent until the provider says otherwise.
      dispatched = false
    // Once, into the vault or, after this broker has given it up, into a file for the next one.
    function finish(state: Settlement['outcome'], usage?: unknown) {
      reply.raw.removeListener('close', onClose)
      if (recorded) return
      const value = { execution: ex, outcome: state, status, usage }
      if (files && update.phase() === 'released') files.settle(value)
      else settle(g.tenant, op, value)
      recorded = true
      update.calls.delete(ex)
    }
    // Nothing was sent: the reservation comes back whole.
    function refund() {
      reply.raw.removeListener('close', onClose)
      if (recorded) return
      if (files && update.phase() === 'released')
        files.settle({ execution: ex, outcome: 'ambiguous', status, usage: undefined })
      else
        tx(() => {
          usageLedger.finish(ex, 'failed_safe', undefined, status)
          meter.refund(ex)
          run("UPDATE runs SET state='failed_safe' WHERE id=?", ex)
          event(g.tenant, op + ' · refunded', ex)
        })
      recorded = true
      update.calls.delete(ex)
    }
    update.calls.set(ex, {
      cut() {
        cut = true
        // Recorded here and now: a caller who has stopped reading must not delay it.
        try {
          finish('ambiguous', received?.usage)
        } finally {
          abort.abort()
        }
      },
    })
    try {
      const secret = await credential(c)
      if (reply.raw.destroyed || abort.signal.aborted) fail(499, 'Request closed')
      grant(r)
      checkDispatch(g.tenant, c.provider, c.provider + '.chat')
      if (conn(g.tenant, c.id).revision !== c.revision) fail(409, 'Connection changed')
      attribute(g, c, op, ex, b.model)
      dispatched = true
      const pending = send(providers[c.provider].origin + '/chat/completions', {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
        body: wire,
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(120000)]),
      })
      // Everything written before the provider answers has been written by now.
      update.sent.add(r)
      const response = await pending
      status = response.status
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        throw Error('Upstream refused')
      }
      const reader = response.body.getReader()
      if (b.stream && !response.headers.get('content-type')?.includes('text/event-stream')) {
        await reader.cancel()
        throw Error('Unexpected model response')
      }
      if (b.stream) {
        async function* stream() {
          const usage = (received = new StreamUsage())
          let size = 0,
            done = false,
            tail = ''
          try {
            for (;;) {
              const v = await reader.read()
              if (v.done) {
                if (!/(?:^|\n)data: ?\[DONE\]\s*$/.test(tail))
                  throw Error('Incomplete model stream')
                done = true
                break
              }
              authorizeResult()
              tail = (tail + Buffer.from(v.value).toString()).slice(-256)
              size += v.value.length
              if (size > 8388608) throw Error('Stream limit')
              usage.feed(v.value)
              yield Buffer.from(v.value)
            }
          } catch (error) {
            if (!cut) throw error
            yield Buffer.from(interrupted)
          } finally {
            abort.abort()
            await reader.cancel().catch(() => {})
            finish(done ? 'confirmed' : 'ambiguous', usage.usage)
          }
        }
        return reply
          .type('text/event-stream')
          .header('X-Accel-Buffering', 'no')
          .send(Readable.from(shape ? shape.stream(stream()) : stream()))
      }
      const chunks: Buffer[] = []
      let size = 0
      for (;;) {
        const v = await reader.read()
        if (v.done) break
        size += v.value.length
        if (size > 8388608) {
          await reader.cancel()
          throw Error('Model response too large')
        }
        chunks.push(Buffer.from(v.value))
      }
      authorizeResult()
      const result = JSON.parse(Buffer.concat(chunks).toString())
      finish('confirmed', result.usage)
      return shape ? shape.result(result) : result
    } catch {
      abort.abort()
      if (dispatched) finish('ambiguous')
      else refund()
      if (cut) return refuseUpdating(reply, 'broker_update_interrupted')
      return fail(502, 'Model call outcome uncertain')
    }
  }
  db.exec(
    'CREATE TABLE IF NOT EXISTS uploads(proof TEXT PRIMARY KEY,link TEXT,actor TEXT,conn TEXT,revision INTEGER,size INTEGER,mime TEXT,expires INTEGER)',
  )
  if (!all('PRAGMA table_info(uploads)').some((col) => col.name === 'op')) {
    db.exec('ALTER TABLE uploads ADD COLUMN op TEXT')
    // Pre-upgrade relay proofs lack an operation binding and expire at upgrade.
    run('DELETE FROM uploads WHERE op IS NULL')
  }
  api.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: 4194304 },
    (_r, body, done) => done(null, body),
  )
  api.post('/v1/youtube/uploads:relay', { bodyLimit: 4194304 }, async (r) => {
    if (!relay) fail(404, 'Relay unavailable')
    const g = grant(r),
      c = conn(g.tenant, g.connection_id)
    checkDispatch(g.tenant, c.provider)
    attribute(g, c, 'youtube.upload.relay')
    const location = String(r.headers['openpassword-upload-link'] || ''),
      proof = String(r.headers['openpassword-relay-seal'] || '')
    const u =
      get(
        'SELECT * FROM uploads WHERE proof=? AND link=? AND actor=? AND conn=? AND revision=? AND expires>?',
        digest(proof),
        digest(location),
        g.id,
        c.id,
        c.revision,
        now(),
      ) ?? fail(403, 'Upload not authorized')
    if (!c.active || r.headers['openpassword-connection'] !== c.id)
      fail(403, 'Upload connection changed')
    const range = String(r.headers['openpassword-content-range'] || ''),
      match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range)
    const data = r.body ?? Buffer.alloc(0),
      mime = r.headers['openpassword-content-type'] || u.mime
    const probe = range === 'bytes */' + u.size
    if (
      !Buffer.isBuffer(data) ||
      mime !== u.mime ||
      !(probe
        ? data.length === 0
        : match &&
          Number(match[3]) === u.size &&
          Number(match[2]) < u.size &&
          Number(match[2]) - Number(match[1]) + 1 === data.length &&
          data.length > 0)
    )
      fail(422, 'Invalid upload chunk')
    const token = await credential(c)
    grant(r)
    checkDispatch(g.tenant, c.provider, u.op)
    if (conn(g.tenant, c.id).revision !== c.revision) fail(409, 'Connection changed')
    const response = await send(location, {
      method: 'PUT',
      redirect: 'manual',
      headers: { Authorization: 'Bearer ' + token, 'Content-Range': range, 'Content-Type': u.mime },
      body: new Uint8Array(data as Buffer),
      signal: AbortSignal.timeout(120000),
    })
    if (![200, 201, 308].includes(response.status)) {
      await response.body?.cancel()
      return { status: response.status, range: null, resource: null, reason: null }
    }
    const body = response.status !== 308 ? ((await response.json()) as Row) : {}
    if (response.status === 308) await response.body?.cancel()
    return {
      status: response.status,
      range: response.headers.get('range'),
      resource:
        response.status === 308
          ? null
          : {
              id: typeof body.id === 'string' ? body.id : null,
              status: { privacyStatus: body.status?.privacyStatus ?? null },
            },
      reason: null,
    }
  })
  function issueScope(r: FastifyRequest, connection: string) {
    const g = grant(r),
      c = conn(g.tenant, g.connection_id)
    const resources = JSON.parse(
      get('SELECT labels FROM resources WHERE conn=?', c.id)?.labels ?? '[]',
    )
    const folder = uploadFolder(resources)
    if (
      connection !== c.id ||
      c.provider !== 'hubspot' ||
      !c.active ||
      !JSON.parse(g.ops).includes(bundleOperation) ||
      !folder
    )
      fail(403, 'Issue publication unavailable')
    checkDispatch(g.tenant, c.provider, bundleOperation)
    return { tenant: g.tenant, actor: g.id, conn: c.id, revision: c.revision, folder: folder! }
  }
  api.addContentTypeParser(
    ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
    { parseAs: 'buffer', bodyLimit: 4194304 },
    (_r, body, done) => done(null, body),
  )
  api.post('/v1/hubspot/issue-assets', { bodyLimit: 4194304 }, async (r, reply) => {
    const q = z
      .object({ connection_id: name, file_name: z.string(), sha256: z.string() })
      .strict()
      .parse(r.query)
    const scope = issueScope(r, q.connection_id)
    const file = await issues.stage(
      scope,
      r.body as Buffer,
      q.file_name,
      String(r.headers['content-type']),
      q.sha256,
      () => {
        if (issueScope(r, q.connection_id).revision !== scope.revision)
          fail(409, 'Connection changed')
      },
    )
    return reply.code(201).send(file)
  })
  api.post(
    '/v1/gemini/references',
    {
      bodyLimit: 4194304,
      // The image parser would otherwise read up to 4 MiB before anything is checked. An upload
      // without a valid bearer, or without a declared length within the limit, is refused before
      // its body is read.
      onRequest: async (r) => {
        const g = bearer(r)
        countGrant(r, g.id)
        const length = String(r.headers['content-length'] ?? '')
        if (!/^\d{1,9}$/.test(length) || Number(length) > referenceBytesMax)
          fail(413, 'Reference image too large')
      },
    },
    async (r, reply) => {
      const q = z
        .object({ connection_id: name, sha256: z.string().regex(/^[0-9a-f]{64}$/) })
        .strict()
        .parse(r.query)
      const g = grant(r)
      if (q.connection_id !== g.connection_id) fail(403, 'Outside this agent access')
      const c = conn(g.tenant, q.connection_id)
      if (
        c.provider !== 'google_gemini' ||
        !c.active ||
        !JSON.parse(g.ops).includes('gemini.image.edit')
      )
        fail(403, 'Outside this agent access')
      checkDispatch(g.tenant, c.provider, 'gemini.image.edit')
      const type = String(r.headers['content-type'] ?? '')
      if (type.split(';')[0].trim().toLowerCase() !== 'image/png')
        fail(415, 'Send the image as image/png')
      // The same image staged again by the same grant is the same reference, answered the same way.
      const scope = { tenant: g.tenant, actor: g.id, conn: c.id }
      const staged = references.stage(scope, r.body, q.sha256)
      return reply.code(201).send(staged.reference)
    },
  )
  api.get('/v1/hubspot/issues/:id', async (r) => {
    const q = z.object({ connection_id: name }).strict().parse(r.query)
    return issues.inspect(issueScope(r, q.connection_id), id(r))
  })
  const operationBody = 65536,
    // Room for the JSON around a stored-key call's body: method, path, query, headers and the invocation's own fields.
    envelopeBytes = 65536
  // A stored-key call over 64 KiB is admitted from its headers alone, before any of its body is read: a live grant that
  // names the operation, whose issuer may still use the connection, that is within its request rate and is not bound to
  // a host (a host's proof covers the body, so it cannot be checked first), on a stored secret with a call policy whose
  // size the stated length fits. Anyone else keeps the usual limit. The handler still checks the grant in full.
  async function admitSecretCall(r: FastifyRequest) {
    // A body of unstated length could only be judged by reading it, so this route takes none.
    if (r.headers['content-length'] === undefined) fail(411, 'Send this call with a Content-Length')
    const declared = Number(r.headers['content-length'])
    if (!(declared > operationBody)) return
    const tooLarge = () => fail(413, 'Request body is too large')
    const token = /^Bearer ([A-Za-z0-9_-]+)$/.exec(r.headers.authorization || '')?.[1]
    if (!token) return tooLarge()
    const g =
      get(
        'SELECT * FROM grants WHERE access=? AND active=1 AND access_until>? AND expires>?',
        digest(token),
        now(),
        now(),
      ) ?? tooLarge()
    if (!JSON.parse(g.ops).includes(secretCallOperation)) tooLarge()
    if (
      get('SELECT host FROM host_grants WHERE grant_id=?', g.id) ||
      hostAccess.managed(g.tenant) ||
      r.headers['openpassword-host']
    )
      tooLarge()
    checkIssuer(g)
    const c = get('SELECT provider,active FROM connections WHERE tenant=? AND id=?', g.tenant, g.connection_id)
    const p = c?.active && c.provider === 'stored_secret' ? secretPolicy(g.connection_id) : undefined
    if (!p || declared > Math.ceil(p.max_request_bytes / 3) * 4 + envelopeBytes) tooLarge()
    // Counted here, once for the request: the handler's own grant check does not count it again.
    countGrant(r, g.id)
  }
  async function invokeOperation(r: FastifyRequest, operation: string) {
    const g = grant(r),
      b = invocation.parse(r.body)
    if (operation !== b.operation_id + ':invoke') fail(400, 'Operation mismatch')
    if (b.connection_id !== g.connection_id || !JSON.parse(g.ops).includes(b.operation_id))
      fail(403, 'Outside this agent access')
    const c = conn(g.tenant, b.connection_id)
    if (
      c.provider === 'remote_gateway' ||
      (b.operation_id === c.provider + '.chat' &&
        get('SELECT 1 FROM model_leases WHERE grant_id=?', g.id))
    )
      fail(403, 'Use the metered chat endpoint for this agent access')
    const a = providers[c.provider].actions.find((x) => x.id === b.operation_id)!
    attribute(g, c, a.id)
    const revision = connectorRevision(c.provider, a.id)
    const legacyOne =
      b.connector_revision === '1' &&
      !sourceOperation(a.id) &&
      c.provider !== 'google_sheets' &&
      !['google.gmail.messages.read_page', 'google.gmail.labels.list'].includes(a.id)
    if (b.connector_revision && b.connector_revision !== revision && !legacyOne)
      fail(400, 'Unknown connector revision')
    const hash = requestHash(b)
    if (
      a.id.startsWith('loops.contacts.') &&
      ['loops.contacts.import_chunk', 'loops.contacts.inspect_batch'].includes(a.id)
    ) {
      checkDispatch(g.tenant, c.provider, a.id)
      if (
        b.expect &&
        (!fenced(r) ||
          b.expect.connection_revision !== String(c.revision) ||
          b.expect.external_identity !== deviceIdentity(g, c))
      )
        fail(400, 'connection_binding_changed')
      const labels: string[] = JSON.parse(
        get('SELECT labels FROM resources WHERE conn=?', c.id)?.labels || '[]',
      )
      return batch({
        tenant: g.tenant,
        conn: c.id,
        actor: g.id,
        op: a.id,
        key: b.idempotency_key,
        revision: c.revision,
        args: b.arguments,
        lists: labels,
        token: await credential(c),
        reauthorize: () => {
          grant(r)
          checkDispatch(g.tenant, c.provider, a.id)
          if (conn(g.tenant, c.id).revision !== c.revision) fail(409, 'Connection changed')
        },
      })
    }
    if (
      a.id === c.provider + '.chat' &&
      get('SELECT grant_id FROM model_leases WHERE grant_id=?', g.id)
    )
      fail(409, 'Use the lease-aware chat endpoint for this agent access')
    const old = get(
      'SELECT * FROM runs WHERE actor=? AND conn=? AND idem=?',
      g.id,
      c.id,
      b.idempotency_key,
    )
    if (old && old.hash !== hash) fail(400, 'request_changed_under_key')
    if (old?.outcome) {
      const result = open(old.outcome, old.id + '/outcome')
      // A call refused because its connection moved is refused the same way when it is repeated.
      if (result.normalized_error?.code === 'CONNECTION_CHANGED') fail(409, 'Connection changed')
      return {
        ...result,
        ...(a.id.endsWith('.upload_session.create')
          ? { result: { upload_url: null, relay_seal: null, replayed: true } }
          : {}),
        receipt: { ...result.receipt, replayed: true },
      }
    }
    if (old?.state === 'running') return { status: 'ambiguous', execution_id: old.id }
    checkDispatch(g.tenant, c.provider, a.id)
    const secretCall = a.id === secretCallOperation,
      reveal = a.id === secretRevealOperation,
      policy = secretCall ? secretPolicy(c.id) : undefined
    // A reveal always needs a grant bound to an enrolled host (so its proof is checked), even in a workspace that
    // does not require host binding, and a connection whose owner has allowed it.
    const revealHost = reveal
      ? get(
          'SELECT h.label AS label FROM host_grants hg JOIN cli_hosts h ON h.id=hg.host WHERE hg.grant_id=? AND h.revoked=0',
          g.id,
        )
      : undefined
    if (reveal && Object.keys(b.arguments).length) fail(422, 'A reveal takes no arguments')
    if (reveal && !revealHost) fail(403, 'A reveal needs agent access bound to an enrolled computer')
    if (reveal && !get('SELECT conn FROM secret_reveal_allowed WHERE conn=?', c.id))
      fail(409, 'Its owner has not allowed this stored key to be revealed')
    if (secretCall && !policy)
      fail(409, 'This stored key has no call policy: its owner sets one in the console first')
    let unseen = false
    try {
      unseen = !!policy && opaqueWrite(b.arguments, policy)
    } catch {
      fail(422, 'Invalid operation arguments')
    }
    if (unseen)
      fail(
        422,
        'This write cannot be shown in full for approval (a body that is not plain text, or over 16 KiB of query, headers and body); the owner allows such writes with opaque_writes in the call policy',
      )
    if (
      !c.active ||
      (old && old.revision !== c.revision) ||
      (b.expect &&
        (!fenced(r) ||
          b.expect.external_identity !== deviceIdentity(g, c) ||
          b.expect.connection_revision !== String(c.revision)))
    )
      fail(400, 'connection_binding_changed')
    const gmail =
      a.id.startsWith('google.gmail.') &&
      ['google.gmail.labels.list', 'google.gmail.messages.read_page'].includes(a.id)
    const ex = old?.id ?? 'exec_' + randomUUID(),
      // A stored-key call is a read only when it is a GET; any other method waits for the owner each time.
      effect = reveal
        ? true
        : secretCall
        ? b.arguments.method !== 'GET'
        : a.method !== 'GET' && !['tiktok.status', 'tiktok.creator_info'].includes(a.id)
    if (old?.state === 'denied') return { status: 'refused', execution_id: ex }
    let args = b.arguments
    if (a.id === 'linkedin.post') {
      if (old && open(old.preview, ex + '/preview').commentary_format !== linkedinLiteralFormat)
        fail(409, 'Submit a new LinkedIn request for approval')
      const problem = linkedinCommentaryProblem(b.arguments.commentary)
      if (problem !== null) return fail(422, 'Invalid LinkedIn commentary: ' + problem)
      const commentary = linkedinCommentary(b.arguments.commentary)!
      args = { ...b.arguments, commentary }
    }
    const stored = storedCredential(c)
    let secret = typeof stored === 'string' ? stored : stored.access_token
    // An edit's images are read from what this grant staged, and checked against the digests it
    // names, before the request is built and before any approval is asked for.
    let staged: ResolvedReference[] | null = null
    if (a.id === 'gemini.image.edit') {
      let named: { reference_id: string; sha256: string }[]
      try {
        named = geminiEditCheck(b.arguments)
      } catch {
        return fail(422, 'Invalid operation arguments')
      }
      staged = references.resolve({ tenant: g.tenant, actor: g.id, conn: c.id }, named)
    }
    const images = staged?.map((x) => x.base64)
    const connectorResources = () =>
      JSON.parse(get('SELECT labels FROM resources WHERE conn=?', c.id)?.labels ?? '[]') as string[]
    let connectorRead:
      ReturnType<typeof telegramReadPlan> | ReturnType<typeof twilioReadPlan> | undefined
    let templateSend: ReturnType<typeof twilioTemplatePlan> | undefined
    let request: ReturnType<typeof buildRequest>
    try {
      // Built and checked before any approval is asked for, so a refused request writes nothing.
      if (a.id === twilioTemplateSend)
        templateSend = twilioTemplatePlan(b.arguments, connectorResources(), secret)
      if (!old && whatsappSends.includes(a.id)) {
        const daily = sendLimit(g.id)
        // Without a cap, or with a cap of zero, a template send never runs.
        if (a.id === twilioTemplateSend && !daily) throw new ConnectorSendRefusal('twilio_send_cap_zero')
        // Nobody is asked to approve a send today's cap would refuse. It is checked again just before sending.
        if (daily !== undefined && sendsUsed(g.id) >= daily)
          throw new ConnectorSendRefusal('twilio_daily_cap_exhausted')
      }
      if (a.id === telegramRead)
        connectorRead = telegramReadPlan(b.arguments, connectorResources(), secret)
      if (twilioReads.some((read) => read === a.id))
        connectorRead = twilioReadPlan(
          a.id,
          b.arguments,
          connectorResources(),
          secret,
          limits.connectorReadClock?.() ?? now(),
        )
      // A reveal sends nothing: the broker answers it itself, so there is no request to build.
      request = reveal
        ? (null as never)
        : (connectorRead ??
        (templateSend as unknown as ReturnType<typeof buildRequest> | undefined) ??
        buildRequest(
          c.provider,
          a.id,
          a.id === 'google.gmail.messages.read_page' ? {} : args,
          secret,
          images,
          policy,
        ))
    } catch (error) {
      if (error instanceof ConnectorReadError)
        return {
          status: 'failed_safe',
          execution_id: ex,
          normalized_error: { code: 'REQUEST_REFUSED', message: error.message },
        }
      return fail(422, 'Invalid operation arguments')
    }
    pruneArtifacts()
    if (
      ['gemini.image.generate', 'gemini.image.edit'].includes(a.id) &&
      artifactBytes(g.tenant) >= artifactMax
    )
      fail(409, 'Artifact storage is full')
    if (a.id === 'youtube.playlist_items.insert') {
      // Only playlists the owner listed on the connection as `playlist:<id>` may be added to.
      const allowed: string[] = JSON.parse(
        get('SELECT labels FROM resources WHERE conn=?', c.id)?.labels || '[]',
      )
      const snippet = b.arguments.snippet as
        | { playlistId?: unknown; resourceId?: { kind?: unknown; videoId?: unknown } }
        | undefined
      const playlist = snippet?.playlistId
      // A malformed request is refused as such; a well-formed one for a playlist the owner did not list is outside.
      if (
        !snippet ||
        typeof snippet !== 'object' ||
        typeof playlist !== 'string' ||
        !/^[A-Za-z0-9_-]{2,64}$/.test(playlist) ||
        snippet.resourceId?.kind !== 'youtube#video' ||
        typeof snippet.resourceId.videoId !== 'string' ||
        !/^[A-Za-z0-9_-]{11}$/.test(snippet.resourceId.videoId)
      )
        fail(422, 'Invalid operation arguments')
      if (!allowed.includes('playlist:' + playlist)) fail(403, 'Resource outside connection')
    }
    if (
      ['google_sheets', 'supabase_data'].includes(c.provider) ||
      ['revolut.business.transactions.read_page', 'revolut.transactions.list'].includes(a.id)
    ) {
      const allowed: string[] = JSON.parse(
        get('SELECT labels FROM resources WHERE conn=?', c.id)?.labels || '[]',
      )
      if (
        !allowed.includes(
          String(
            b.arguments[
              c.provider === 'google_sheets'
                ? 'spreadsheet_id'
                : c.provider === 'revolut'
                  ? 'account_id'
                  : 'table'
            ],
          ),
        )
      )
        fail(403, 'Resource outside connection')
    }
    const upload = a.id.endsWith('.upload_session.create') ? uploadRequest(a.id, b.arguments) : null
    const scope = a.id === bundleOperation ? issueScope(r, c.id) : null
    const bundle = scope ? issues.manifest(scope, b.arguments) : null
    const template = templateOps.includes(a.id)
      ? templatePlan(
          a.id,
          b.arguments,
          JSON.parse(get('SELECT labels FROM resources WHERE conn=?', c.id)?.labels ?? '[]'),
        )
      : null
    let draftId: string | null = null
    if (a.id === 'hubspot.newsletter.update_draft') {
      const creator = get(
        "SELECT id,outcome FROM runs WHERE id=? AND tenant=? AND conn=? AND revision=? AND op='hubspot.newsletter.create_draft' AND state='confirmed'",
        name.parse(b.arguments.creation_execution_id),
        g.tenant,
        c.id,
        c.revision,
      )
      draftId = creator && open(creator.outcome, creator.id + '/outcome').result?.remote_id
      if (!draftId || !/^\d{1,20}$/.test(draftId)) fail(403, 'Original draft creation unavailable')
    }
    const inspect = a.id.endsWith('.newsletter.inspect_draft'),
      structure = a.id === 'hubspot.newsletter.read_email_structure',
      threadRef = ['threads.container.publish', 'threads.container.status'].includes(a.id)
    let boundId: string | null = null
    if (inspect || threadRef || (structure && b.arguments.creation_execution_id)) {
      if (structure && b.arguments.email_id) fail(422, 'Choose a single reference')
      const op = threadRef ? 'threads.container.create' : c.provider + '.newsletter.create_draft'
      const made = get(
        "SELECT id,hash,outcome FROM runs WHERE tenant=? AND conn=? AND revision=? AND op=? AND id=? AND state='confirmed'",
        g.tenant,
        c.id,
        c.revision,
        op,
        name.parse(b.arguments.creation_execution_id),
      )
      if (!made || (inspect && b.arguments.creation_request_digest !== 'sha256:' + made.hash))
        return fail(403, 'Original creation unavailable')
      const result = open(made.outcome, made.id + '/outcome').result
      boundId = threadRef ? result.container_id : result.remote_id
      if (!boundId || !/^\d{1,40}$/.test(boundId)) fail(403, 'Invalid creation identity')
    } else if (structure) {
      boundId = z
        .string()
        .regex(/^\d{1,20}$/)
        .parse(b.arguments.email_id)
      if (
        !JSON.parse(
          get('SELECT labels FROM resources WHERE conn=?', c.id)?.labels ?? '[]',
        ).includes(boundId)
      )
        fail(403, 'Reference email not selected')
    }
    if (['threads.container.create', 'bluesky.post.create'].includes(a.id)) {
      const text = z.string().min(1).parse(b.arguments.text)
      if (
        hiddenCharacters(text) ||
        (a.id.startsWith('threads')
          ? Array.from(text).length > 500
          : Buffer.byteLength(text) > 3000)
      )
        fail(422, 'Invalid post text')
      if (
        a.id === 'bluesky.post.create' &&
        (!/^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(c.identity) ||
          typeof stored !== 'string' ||
          !stored.trimStart().startsWith('{'))
      )
        fail(403, 'Verified Bluesky session required')
    }
    const standing =
      !old &&
      tx(() => {
        const day = iso(now()).slice(0, 10),
          limit =
            ['loops.newsletter.create_campaign', 'loops.newsletter.update_email_message'].includes(
              a.id,
            ) ||
            reveal ||
            (a.id === 'hubspot.newsletter.update_draft' &&
              !JSON.stringify(b.arguments).match(
                /"(audience|audience_segment_id|audience_filter|mailing_list_id|mailing_list_ids|subscriber_filter|segment|segment_id|recipients|to)":/,
              ))
              ? get('SELECT daily FROM draft_limits WHERE actor=? AND until>?', g.id, now())
              : null
        // The calls left of the number the owner approved for this access; a daily allowance, where set, rules first.
        const budget =
          !limit && budgetOperations.has(a.id)
            ? get('SELECT total,used FROM call_budgets WHERE grant_id=?', g.id)
            : null
        const blocked =
          (limit || budget) &&
          get(
            // A reveal is held back only by this grant's own earlier ask, not by another grant's.
            "SELECT id FROM runs WHERE conn=? AND hash=? AND state IN ('pending','denied') AND (?=0 OR actor=?)",
            c.id,
            hash,
            reveal ? 1 : 0,
            g.id,
          )
        const used = limit
          ? get('SELECT used FROM draft_usage WHERE actor=? AND day=?', g.id, day)?.used || 0
          : 0
        if (scope && bundle) issues.reserve(scope, bundle, ex)
        const budgeted = !!budget && !blocked && budget.used < budget.total
        if (budgeted) {
          run('UPDATE call_budgets SET used=used+1 WHERE grant_id=?', g.id)
          event(g.tenant, 'Call sent without asking, within the number approved for this access', ex)
        }
        const reserve = !!limit && !blocked && used < limit.daily
        if (reserve) {
          run(
            'INSERT INTO draft_usage VALUES(?,?,1) ON CONFLICT(actor,day) DO UPDATE SET used=used+1',
            g.id,
            day,
          )
          event(
            g.tenant,
            reveal ? 'Reveal sent without asking, within its daily allowance' : 'Standing draft approval consumed',
            ex,
          )
        }
        run(
          'INSERT INTO runs VALUES(?,?,?,?,?,?,?,?,?,?,NULL,?)',
          ex,
          g.tenant,
          g.id,
          c.id,
          a.id,
          b.idempotency_key,
          hash,
          c.revision,
          effect && !reserve && !budgeted ? 'pending' : 'running',
          seal(
            (() => {
              // The owner sees the method, the origin, the path, the query and header names and the body's size;
              // never the key.
              if (secretCall && policy) return secretCallPreview(b.arguments, policy)
              // The owner sees which key goes to which computer; never the key.
              if (reveal)
                return { schema: 'stored-secret-reveal/1', connection: c.label, host: revealHost?.label ?? null }
              if (scope && bundle)
                return {
                  schema: 'hubspot-issue/1',
                  ...bundle,
                  folder: scope.folder + bundle.issue_id,
                }
              // The owner sees the prompt and which images, in order, by digest and size; never the
              // image bytes.
              if (staged)
                return {
                  schema: 'gemini-image-edit/1',
                  model: b.arguments.model,
                  prompt: b.arguments.prompt,
                  image_size: b.arguments.image_size ?? '1K',
                  ...(b.arguments.aspect_ratio === undefined
                    ? {}
                    : { aspect_ratio: b.arguments.aspect_ratio }),
                  references: staged.map((x) => ({
                    position: x.position,
                    sha256: x.sha256,
                    size_bytes: x.size_bytes,
                  })),
                }
              // The owner sees the sender the message will come from, which the caller cannot choose.
              if (templateSend)
                return {
                  from: templateSend.sender,
                  template_name: templateSend.template_name,
                  ...b.arguments,
                }
              if (a.id === 'linkedin.post')
                return { ...b.arguments, commentary_format: linkedinLiteralFormat }
              const snapshot = approvalSnapshot(a.id, b.arguments, {
                device_id: g.id,
                device_name: g.label,
                application_id: null,
              })
              return snapshot
                ? { snapshot, snapshot_digest: snapshotDigest(snapshot) }
                : b.arguments
            })(),
            ex + '/preview',
          ),
          now(),
        )
        return reserve || budgeted
      })
    if (effect && !standing && (!old || old.state === 'pending'))
      return {
        status: 'approval_required',
        execution_id: ex,
        approval_url: origin + '/approvals/' + ex,
      }
    if (old && !run("UPDATE runs SET state='running' WHERE id=? AND state='approved'", ex).changes)
      fail(409, 'Execution already claimed')
    let outcome: Row
    let changed = false
    try {
      if (
        !connectorRead &&
        (typeof stored !== 'string' ||
          (['bluesky', 'reddit_read', 'github_read'].includes(c.provider) &&
            stored.trimStart().startsWith('{')))
      ) {
        secret = await credential(c)
        grant(r)
        checkDispatch(g.tenant, c.provider, a.id)
        if (conn(g.tenant, c.id).revision !== c.revision) throw Error('Connection changed')
        request = buildRequest(
          c.provider,
          a.id,
          a.id === 'google.gmail.messages.read_page' ? {} : args,
          secret,
          images,
          policy,
        )
      }
      if (inspect || structure) request.url.pathname += '/' + boundId
      if (a.id === 'threads.container.create')
        request.init.body = JSON.stringify({ media_type: 'TEXT', text: b.arguments.text })
      if (a.id === 'threads.container.status') {
        request.url.pathname = '/v1.0/' + boundId
        request.url.search = 'fields=id,status,error_message'
      }
      if (a.id === 'threads.container.publish') {
        if (
          !run(
            'INSERT OR IGNORE INTO threads_publications VALUES(?,?)',
            String(b.arguments.creation_execution_id),
            ex,
          ).changes
        )
          throw Error('Container already claimed')
        request.init.body = JSON.stringify({ creation_id: boundId })
      }
      if (a.id === 'bluesky.post.create')
        request.init.body = JSON.stringify({
          repo: c.identity,
          collection: 'app.bsky.feed.post',
          record: { $type: 'app.bsky.feed.post', text: b.arguments.text, createdAt: iso(now()) },
        })
      const loopUpdate = [
        'loops.newsletter.update_email_message',
        'loops.newsletter.update_campaign_audience',
      ].includes(a.id)
      const loopsCheck = () => {
        grant(r)
        checkDispatch(g.tenant, c.provider, a.id)
        const current = conn(g.tenant, c.id)
        if (!current.active || current.revision !== c.revision) fail(409, 'Connection changed')
      }
      const currentCampaign = async () => {
        const u = buildRequest(
            'loops',
            'loops.newsletter.get_campaign',
            { campaign_id: b.arguments.campaign_id },
            secret,
          ),
          res = await pacedLoops(c.id, u.url, u.init, now() + 30000, loopsCheck)
        if (!res.ok) {
          await res.body?.cancel()
          throw Error('Campaign unavailable')
        }
        const d = z.object({ id: z.string(), status: z.string() }).parse(await res.json())
        if (d.id !== b.arguments.campaign_id || d.status !== 'Draft')
          throw Error('Campaign is no longer a draft')
      }
      if (loopUpdate) {
        const created = get(
          "SELECT child FROM loops_created WHERE conn=? AND revision=? AND kind='campaign' AND remote=?",
          c.id,
          c.revision,
          String(b.arguments.campaign_id),
        )
        if (
          !created ||
          (a.id.endsWith('update_email_message') && created.child !== b.arguments.email_message_id)
        )
          throw Error('Campaign was not created here')
        await currentCampaign()
      }
      if (
        a.id === 'loops.newsletter.complete_upload' &&
        !get(
          "SELECT remote FROM loops_created WHERE conn=? AND revision=? AND kind='upload' AND remote=? AND until>?",
          c.id,
          c.revision,
          String(b.arguments.email_asset_id),
          now(),
        )
      )
        throw Error('Upload unavailable')
      if (a.id === 'youtube.playlist_items.insert') {
        // A listed playlist may be public, and a video added to a public playlist is discoverable whatever its own
        // setting. The destination is read now, with the same credential, and must be private at this moment.
        const playlist = String((b.arguments.snippet as { playlistId: string }).playlistId)
        const check = await send(
          'https://www.googleapis.com/youtube/v3/playlists?part=status&id=' + encodeURIComponent(playlist),
          { headers: request.init.headers, redirect: 'error', signal: AbortSignal.timeout(15000) },
        )
        if (!check.ok) {
          await check.body?.cancel()
          throw Error('Playlist is not private')
        }
        const found = z
          .object({ items: z.array(z.object({ status: z.object({ privacyStatus: z.string() }) })) })
          .parse(await check.json())
        if (found.items?.[0]?.status?.privacyStatus !== 'private')
          throw Error('Playlist is not private')
        // The grant, the dispatch policy and the connection may have changed while that answer was awaited.
        grant(r)
        checkDispatch(g.tenant, c.provider, a.id)
        const live = conn(g.tenant, c.id)
        if (!live.active || live.revision !== c.revision) fail(409, 'Connection changed')
      }
      if (draftId) {
        request.url.pathname += '/' + draftId
        const before = await send(request.url, {
          headers: request.init.headers,
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
        })
        if (!before.ok) {
          await before.body?.cancel()
          throw Error('Draft unavailable')
        }
        const prior = z
          .object({
            id: z.union([z.string(), z.number().int()]),
            state: z.string(),
            type: z.string(),
            isPublished: z.boolean().optional(),
            isTransactional: z.boolean().optional(),
          })
          .parse(await before.json())
        if (
          String(prior.id) !== draftId ||
          !['DRAFT', 'AUTOMATED_DRAFT'].includes(prior.state) ||
          prior.isPublished === true ||
          prior.isTransactional === true ||
          !['BATCH_EMAIL', 'AUTOMATED_EMAIL'].includes(prior.type)
        )
          throw Error('Draft not editable')
        grant(r)
        checkDispatch(g.tenant, c.provider, a.id)
        const current = conn(g.tenant, c.id)
        if (!current.active || current.revision !== c.revision) throw Error('Connection changed')
      }
      const sendCapped =
        a.id === 'twilio.messages.send' && tx(() => reserveSend(g.id)) === false
      if (sendCapped) {
        outcome = {
          status: 'failed_safe',
          execution_id: ex,
          normalized_error: { code: 'REQUEST_REFUSED', message: 'twilio_daily_cap_exhausted' },
        }
      } else if (templateSend) {
        let dispatched = false
        try {
          const result = await templateSend.send(send, () => {
            tx(() => {
              grant(r)
              checkDispatch(g.tenant, c.provider, a.id)
              const live = conn(g.tenant, c.id)
              if (!live.active || live.revision !== c.revision)
                throw new ConnectorSendRefusal('connection_changed')
              // The cap is checked again here: other sends may have used it while this one waited for approval.
              if (!reserveSend(g.id)) throw new ConnectorSendRefusal('twilio_daily_cap_exhausted')
            })
            dispatched = true
          })
          outcome = {
            status: 'confirmed',
            execution_id: ex,
            result,
            receipt: {
              connector_revision: revision,
              request_digest: 'sha256:' + hash,
              result_digest: 'sha256:' + digest(canonical(result)),
            },
          }
        } catch (e) {
          // Nothing was sent unless the provider was called and did not plainly refuse.
          const refused = e instanceof ConnectorSendRefusal || !dispatched
          const moved = e instanceof ConnectorSendRefusal && e.message === 'connection_changed'
          outcome = {
            status: refused ? 'failed_safe' : 'ambiguous',
            execution_id: ex,
            normalized_error: {
              // Like other calls, one refused because its connection moved is refused the same way when repeated.
              code: moved ? 'CONNECTION_CHANGED' : 'REQUEST_REFUSED',
              message:
                e instanceof ConnectorSendRefusal || e instanceof ConnectorSendUnknown
                  ? e.message
                  : refused
                    ? 'send_not_authorized'
                    : 'provider_unavailable',
            },
          }
        }
      } else if (connectorRead) {
        const result = await connectorRead.read(send, () => {
          grant(r)
          checkDispatch(g.tenant, c.provider, a.id)
          const live = conn(g.tenant, c.id)
          if (!live.active || live.revision !== c.revision) fail(409, 'Connection changed')
        })
        outcome = {
          status: 'confirmed',
          execution_id: ex,
          result,
          receipt: {
            connector_revision: revision,
            request_digest: 'sha256:' + hash,
            result_digest: 'sha256:' + digest(canonical(result)),
          },
        }
      } else if (scope && bundle) {
        const result = await issues.sendFiles(scope, bundle, ex, secret, send, () => {
          if (issueScope(r, c.id).revision !== scope.revision) fail(409, 'Connection changed')
        })
        outcome = {
          execution_id: ex,
          status: result.state === 'complete' ? 'confirmed' : 'ambiguous',
          result: result.state === 'complete' ? result : null,
          receipt: { issue_bundle: result, request_digest: 'sha256:' + hash },
        }
      } else if (template) {
        const result = await writeTemplate(template, secret, send, () => {
          grant(r)
          checkDispatch(g.tenant, c.provider, a.id)
          const live = conn(g.tenant, c.id)
          if (!live.active || live.revision !== c.revision) fail(409, 'Connection changed')
        })
        outcome = {
          status: 'confirmed',
          execution_id: ex,
          result,
          receipt: {
            connector_revision: revision,
            request_digest: 'sha256:' + hash,
            result_digest: 'sha256:' + digest(canonical(result)),
          },
        }
      } else if (reveal) {
        // What allowed this reveal is read again, with nothing awaited since the checks above.
        grant(r)
        checkDispatch(g.tenant, c.provider, a.id)
        const live = conn(g.tenant, c.id)
        if (!live.active || live.revision !== c.revision) throw new ConnectionChanged()
        if (!get('SELECT conn FROM secret_reveal_allowed WHERE conn=?', c.id)) throw new ConnectionChanged()
        if (!get('SELECT 1 FROM host_grants hg JOIN cli_hosts h ON h.id=hg.host WHERE hg.grant_id=? AND h.revoked=0', g.id))
          throw new ConnectionChanged()
        // Only the first twelve characters of the key's digest: enough to tell two keys apart, not to find one.
        const fingerprint = digest(secret).slice(0, 12)
        outcome = {
          status: 'confirmed',
          execution_id: ex,
          result: { secret, fingerprint },
          receipt: {
            connector_revision: revision,
            request_digest: 'sha256:' + hash,
            result_digest: 'sha256:' + digest(canonical({ fingerprint })),
          },
        }
      } else if (secretCall && policy) {
        // The address is resolved and checked here, at the moment of sending, and the connection goes to that address
        // only. A transport given to the broker (a test's) is used as it is, after the same check.
        const target = await vetDestination(request.url.hostname, resolveHost, egressHosts, ownAddresses())
        // The lookup was awaited: what allowed this call is read again, with nothing awaited between this and the send.
        recheckSecretCall(g.id, a.id, c, policy)
        const limit = policy.max_response_bytes,
          res = await usageLedger.sendVia(
            transport === fetch ? pinnedFetch(target) : transport,
            request.url,
            request.init,
          )
        // A redirect is never followed, and where it would have led is not handed back.
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel()
          throw new ReadFailure('REQUEST_REFUSED', 'redirect refused')
        }
        if (Number(res.headers.get('content-length') ?? 0) > limit) {
          await res.body?.cancel()
          throw new ReadFailure('REQUEST_REFUSED', 'answer exceeds size cap')
        }
        const reader = res.body?.getReader(),
          chunks: Buffer[] = []
        let size = 0
        if (reader)
          for (;;) {
            const v = await reader.read()
            if (v.done) break
            size += v.value.length
            if (size > limit) {
              await reader.cancel()
              throw new ReadFailure('REQUEST_REFUSED', 'answer exceeds size cap')
            }
            chunks.push(Buffer.from(v.value))
          }
        const bytes = Buffer.concat(chunks)
        // A service that echoes the key back does not get it to the agent.
        if (bytes.includes(secret)) throw new ReadFailure('REQUEST_REFUSED', 'sensitive response')
        const headers: Record<string, string> = {}
        for (const n of secretCallResponseHeaders) {
          const v = res.headers.get(n)
          if (v !== null && !v.includes(secret)) headers[n] = v
        }
        const sha = digest(bytes)
        outcome = {
          status: 'confirmed',
          execution_id: ex,
          result: {
            status: res.status,
            headers,
            body_base64: bytes.toString('base64'),
            body_bytes: bytes.length,
            body_sha256: sha,
          },
          receipt: {
            connector_revision: revision,
            request_digest: 'sha256:' + hash,
            result_digest: 'sha256:' + sha,
          },
        }
      } else if (sourceOperation(a.id)) {
        const result = await readSource(
          a.id,
          request.url,
          request.init.headers,
          send,
          hash,
          () =>
            tx(() => {
              grant(r)
              checkDispatch(g.tenant, c.provider, a.id)
              const day = iso(now()).slice(0, 10),
                row = get('SELECT * FROM read_budgets WHERE conn=?', c.id)
              if (row && (row.until > now() || (row.day === day && row.used >= 2000)))
                throw new ReadFailure('RATE_LIMITED', 'read budget exhausted')
              run(
                'INSERT INTO read_budgets VALUES(?,?,1,0) ON CONFLICT(conn) DO UPDATE SET used=CASE WHEN day=excluded.day THEN used+1 ELSE 1 END,day=excluded.day',
                c.id,
                day,
              )
            }),
          (until) => {
            run('UPDATE read_budgets SET until=? WHERE conn=?', until, c.id)
          },
        )
        outcome = {
          status: 'confirmed',
          execution_id: ex,
          result,
          receipt: { connector_revision: revision, result_digest: 'sha256:' + result.body_sha256 },
        }
      } else if (a.id === 'gemini.image.generate' || a.id === 'gemini.image.edit') {
        const res = await send(request.url, request.init)
        if (!res.ok) throw await providerAnswer(res)
        if (!res.body) throw Error('Image unavailable')
        // The answer carries the image as base64 inside JSON; it is read under a cap and never kept whole.
        const reader = res.body.getReader(),
          chunks: Buffer[] = []
        let read = 0
        for (;;) {
          const v = await reader.read()
          if (v.done) break
          read += v.value.length
          if (read > 24 * 1048576) {
            await reader.cancel()
            throw Error('Image too large')
          }
          chunks.push(Buffer.from(v.value))
        }
        const parts: { inlineData?: { mimeType?: unknown; data?: unknown } }[] =
          JSON.parse(Buffer.concat(chunks).toString('utf8'))?.candidates?.[0]?.content?.parts ?? []
        // The final supported image is the one handed back. Its type is one of three, each with its own check of what the
        // bytes begin with, its text is plain base64, and the lookup is by the type's own entry only.
        const imageTypes = new Map<string, { ext: string; starts: (b: Buffer) => boolean }>([
          ['image/png', { ext: 'png', starts: (b) => b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) }],
          ['image/jpeg', { ext: 'jpg', starts: (b) => b.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) }],
          [
            'image/webp',
            {
              ext: 'webp',
              starts: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
            },
          ],
        ])
        const inline = parts
          .filter((p) => typeof p.inlineData?.mimeType === 'string' && imageTypes.has(p.inlineData.mimeType))
          .at(-1)?.inlineData
        const encoded = inline?.data
        if (
          !inline ||
          typeof encoded !== 'string' ||
          encoded.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
        )
          throw Error('Image unavailable')
        const mime = String(inline.mimeType),
          kind = imageTypes.get(mime)!,
          bytes = Buffer.from(encoded, 'base64')
        if (!bytes.length || !kind.starts(bytes)) throw Error('Image unavailable')
        if (bytes.length > 10 * 1048576) throw Error('Image too large')
        const artifact = 'art_' + randomUUID(),
          sha = 'sha256:' + digest(bytes),
          filename = 'image.' + kind.ext
        grant(r)
        checkDispatch(g.tenant, c.provider, a.id)
        // After the provider has answered, the connection must still be this one: not retired, and not changed or
        // given another key (either raises its revision). Nothing is stored otherwise.
        const current = get('SELECT active,revision FROM connections WHERE tenant=? AND id=?', g.tenant, c.id)
        if (!current || !current.active || current.revision !== c.revision) throw new ConnectionChanged()
        storeArtifact(g.tenant, c.id, g.id, artifact, {
          binary: true,
          base64: bytes.toString('base64'),
          media_type: mime,
          filename,
        })
        outcome = {
          status: 'confirmed',
          execution_id: ex,
          result: null,
          artifact: {
            artifact_id: artifact,
            content_sha256: sha,
            size_bytes: bytes.length,
            media_type: mime,
            filename,
          },
          receipt: { connector_revision: revision, result_digest: sha },
        }
      } else if (a.id === 'revolut.receipts.get') {
        const res = await send(request.url, request.init)
        if (!res.ok || !res.body) {
          await res.body?.cancel()
          throw Error('Receipt unavailable')
        }
        const reader = res.body.getReader(),
          chunks: Buffer[] = []
        let size = 0
        for (;;) {
          const v = await reader.read()
          if (v.done) break
          size += v.value.length
          if (size > 10485760) {
            await reader.cancel()
            throw Error('Receipt too large')
          }
          chunks.push(Buffer.from(v.value))
        }
        const bytes = Buffer.concat(chunks),
          artifact = 'art_' + randomUUID(),
          sha = 'sha256:' + digest(bytes),
          mime =
            res.headers.get('content-type')?.split(';')[0]?.slice(0, 255) ??
            'application/octet-stream'
        grant(r)
        checkDispatch(g.tenant, c.provider, a.id)
        storeArtifact(g.tenant, c.id, g.id, artifact, { binary: true, base64: bytes.toString('base64') })
        outcome = {
          status: 'confirmed',
          execution_id: ex,
          result: null,
          artifact: {
            artifact_id: artifact,
            content_sha256: sha,
            size_bytes: size,
            media_type: mime,
            filename: 'receipt',
          },
          receipt: { connector_revision: revision, result_digest: sha },
        }
      } else if (upload) {
        const response = await send(upload.url, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + secret,
            'Content-Type': 'application/json',
            'X-Upload-Content-Type': upload.mime,
            'X-Upload-Content-Length': String(upload.size),
          },
          body: upload.body ? JSON.stringify(upload.body) : undefined,
          redirect: 'error',
          signal: AbortSignal.timeout(60000),
        })
        const location = response.headers.get('location')
        await response.body?.cancel()
        if (!response.ok || !location) throw Error('Session unavailable')
        const link = new URL(location)
        if (
          link.origin !== upload.url.origin ||
          link.pathname !== upload.url.pathname ||
          link.username ||
          link.password ||
          link.hash ||
          !link.searchParams.has('upload_id')
        )
          throw Error('Unexpected upload location')
        const proof = relay ? opaque() : null
        if (proof)
          run(
            'INSERT INTO uploads VALUES(?,?,?,?,?,?,?,?,?)',
            digest(proof),
            digest(location),
            g.id,
            c.id,
            c.revision,
            upload.size,
            upload.mime,
            now() + 86400000,
            a.id,
          )
        outcome = {
          status: 'confirmed',
          execution_id: ex,
          result: { upload_url: location, relay_seal: proof },
          receipt: { connector_revision: revision, result_digest: 'sha256:' + digest(ex) },
        }
      } else if (a.id === 'google.gmail.messages.read_page') {
        const labels = JSON.parse(
          get('SELECT labels FROM resources WHERE conn=?', c.id)?.labels || '[]',
        )
        const body = canonical(await gmailPage(b.arguments, labels, secret, send)),
          artifact = 'art_' + randomUUID(),
          sha = 'sha256:' + digest(body)
        storeArtifact(g.tenant, c.id, g.id, artifact, body)
        outcome = {
          status: 'confirmed',
          execution_id: ex,
          result: null,
          artifact: {
            artifact_id: artifact,
            content_sha256: sha,
            size_bytes: Buffer.byteLength(body),
            media_type: 'application/json',
            filename: 'selected-artifact',
          },
          approval_url: null,
          normalized_error: null,
          receipt: { result_digest: sha, connector_revision: revision },
        }
      } else if (a.id === 'linkedin.post') {
        const result = await linkedinCreation(await send(request.url, request.init))
        if (result.post_id.includes(secret)) throw Error('Sensitive response')
        outcome = {
          status: 'confirmed',
          execution_id: ex,
          result,
          receipt: {
            connector_revision: revision,
            request_digest: 'sha256:' + hash,
            result_digest: 'sha256:' + digest(canonical(result)),
          },
        }
      } else {
        const res =
          c.provider === 'loops'
            ? await pacedLoops(c.id, request.url, request.init, now() + 120000, () => {
                grant(r)
                checkDispatch(g.tenant, c.provider, a.id)
                const live = conn(g.tenant, c.id)
                if (!live.active || live.revision !== c.revision) fail(409, 'Connection changed')
              })
            : await send(request.url, request.init)
        if (!res.ok) throw await providerAnswer(res)
        const reader = res.body?.getReader()
        const chunks: Buffer[] = []
        let size = 0
        if (reader)
          for (;;) {
            const item = await reader.read()
            if (item.done) break
            size += item.value.length
            if (size > 10 * 1024 * 1024) {
              await reader.cancel()
              throw Error('Response too large')
            }
            chunks.push(Buffer.from(item.value))
          }
        const raw = Buffer.concat(chunks).toString()
        if (raw.includes(secret)) throw Error('Sensitive response')
        let result = raw
          ? JSON.parse(raw, (k: string, v: unknown, ctx?: { source?: string }) =>
              c.provider === 'revolut' &&
              typeof v === 'number' &&
              ['balance', 'amount', 'fee', 'bill_amount', 'percentage'].includes(k)
                ? (ctx?.source ?? String(v))
                : /^(access_token|refresh_token|client_secret|api_key|password|authorization)$/i.test(
                      k,
                    )
                  ? undefined
                  : v,
            )
          : null
        if (['revolut.business.accounts.list', 'revolut.accounts.read'].includes(a.id)) {
          const ids: string[] = JSON.parse(
            get('SELECT labels FROM resources WHERE conn=?', c.id)?.labels || '[]',
          )
          result = result.filter((x: Row) => ids.includes(x.id))
        }
        if (inspect || structure) {
          const d = c.provider === 'kit' ? (result.broadcast ?? result) : result
          if (String(d.id) !== boundId) throw Error('Provider object identity changed')
          if (structure) {
            const word = (v: unknown, n = 80) =>
              ['string', 'number'].includes(typeof v)
                ? String(v)
                    .replace(/[^A-Za-z0-9_.:/@-]/g, '_')
                    .slice(0, n)
                : null
            const fields = (v: any) =>
              Object.keys(v ?? {})
                .sort()
                .slice(0, 50)
                .map((k) => word(k))
            result = {
              template_path: word(d.content?.templatePath, 200),
              widgets: Object.fromEntries(
                Object.entries(d.content?.widgets ?? {})
                  .slice(0, 100)
                  .map(([k, v]) => [word(k)!, word((v as Row)?.type ?? (v as Row)?.module_id)]),
              ),
              flex_areas: Object.fromEntries(
                Object.entries(d.content?.flexAreas ?? {})
                  .slice(0, 50)
                  .map(([k, v]) => [word(k)!, fields(v)]),
              ),
              subscription_id: word(d.subscriptionDetails?.subscriptionId),
              office_location_id: word(d.subscriptionDetails?.officeLocationId),
              state: word(d.state),
            }
          } else {
            const common = {
              observation_ref: c.provider + '-observation-' + randomUUID().replaceAll('-', ''),
              remote_id: boundId,
              observed_at: iso(now()),
              publication_authorization: 'not_authorized',
            }
            if (c.provider === 'kit')
              result = {
                ...common,
                provider_content_digest:
                  typeof d.content === 'string'
                    ? digest(
                        canonical({
                          subject: d.subject,
                          content: d.content,
                          preview_text: d.preview_text,
                        }),
                      )
                    : null,
                provider_version: d.updated_at ?? null,
                provider_result_digest: digest(canonical(d)),
                resource_url: request.url.href,
                resource_link_kind: 'authenticated_provider_api',
                verified_link: null,
                matches_creation_content: null,
                delivery_state:
                  d.public === false && d.send_at == null ? 'draft' : 'requires_review',
              }
            else {
              const content = {
                subject: d.subject ?? null,
                from_name: d.from?.fromName ?? null,
                plain_text: d.content?.plainTextVersion ?? null,
                body_html: d.content?.html ?? null,
              }
              result = {
                ...common,
                ...content,
                readable_digest: digest(
                  canonical(
                    Object.fromEntries(
                      Object.entries(content).filter(([, v]) => typeof v === 'string'),
                    ),
                  ),
                ),
                provider_version: d.updatedAt ?? null,
                provider_state: d.state ?? null,
                delivery_state: d.state === 'DRAFT' ? 'draft' : 'requires_review',
              }
            }
          }
        }
        if (a.id === 'threads.container.create') {
          result = {
            container_id: z.string().regex(/^\d+$/).parse(result.id),
            stage: 'created',
            creation_execution_id: ex,
          }
        }
        if (a.id === 'threads.container.publish') {
          result = { post_id: z.string().regex(/^\d+$/).parse(result.id), stage: 'published' }
        }
        if (a.id === 'threads.container.status') {
          if (String(result.id) !== boundId) throw Error('Container mismatch')
          result = { container_id: boundId, provider_status: z.string().parse(result.status) }
        }
        if (a.id === 'bluesky.post.create') {
          if (
            typeof result.cid !== 'string' ||
            !result.cid ||
            typeof result.uri !== 'string' ||
            !result.uri.startsWith('at://' + c.identity + '/app.bsky.feed.post/')
          )
            throw Error('Record identity changed')
          result = { uri: result.uri, cid: result.cid, stage: 'published' }
        }
        if (a.id === 'loops.newsletter.update_email_message') {
          if (result?.id !== b.arguments.email_message_id || !result.contentRevisionId)
            throw Error('Revision unconfirmed')
          await currentCampaign()
          result = {
            provider: 'loops',
            operation: 'update_email_message',
            delivery_state: 'draft',
            publication_authorization: 'not_authorized',
            remote_id: result.id,
            content_revision_id: result.contentRevisionId,
            lmx_sha256: digest(String(b.arguments.lmx)),
            warning_count: Array.isArray(result.warnings) ? result.warnings.length : 0,
          }
        }
        if (a.id === 'loops.newsletter.update_campaign_audience') {
          if (result?.id !== b.arguments.campaign_id || result.status !== 'Draft')
            throw Error('Draft unconfirmed')
          result = {
            provider: 'loops',
            operation: 'update_campaign_audience',
            delivery_state: 'draft',
            publication_authorization: 'not_authorized',
            remote_id: result.id,
            mailing_list_id: result.mailingListId ?? null,
            audience_segment_id: result.audienceSegmentId ?? null,
          }
        }
        if (
          a.id === 'loops.newsletter.create_upload' ||
          a.id === 'loops.newsletter.complete_upload'
        ) {
          const create = a.id.endsWith('create_upload'),
            id = z
              .string()
              .regex(/^[A-Za-z0-9_-]{1,80}$/)
              .parse(result?.emailAssetId),
            u = new URL(create ? result.presignedUrl : result.finalUrl)
          if (
            u.protocol !== 'https:' ||
            u.username ||
            u.password ||
            u.port ||
            u.hash ||
            (create
              ? u.hostname !== 'loops-assets.s3.amazonaws.com' || u.pathname !== '/uploads/' + id
              : !(u.hostname.endsWith('.loops.so') || u.hostname.endsWith('.vialoops.com')) ||
                id !== b.arguments.email_asset_id)
          )
            throw Error('Upload address refused')
          result = {
            provider: 'loops',
            operation: create ? 'create_upload' : 'complete_upload',
            publication_authorization: 'not_authorized',
            remote_id: id,
            ...(create
              ? { created_at: iso(now()), ...b.arguments, upload_url: u.href }
              : { final_url: u.href }),
          }
        }
        result =
          a.id === 'revolut.transactions.list'
            ? project('revolut.business.transactions.read_page', result, b.arguments).transactions
            : a.id === 'revolut.accounts.read'
              ? project('revolut.business.accounts.list', result, b.arguments).accounts
              : project(a.id, result, b.arguments)
        if (
          [
            'kit.newsletter.create_draft',
            'hubspot.newsletter.create_draft',
            'hubspot.newsletter.update_draft',
          ].includes(a.id)
        ) {
          const d = c.provider === 'kit' ? (result?.broadcast ?? result) : result
          if (
            !d ||
            (draftId && String(d.id) !== draftId) ||
            !['number', 'string'].includes(typeof d.id) ||
            !String(d.id) ||
            d.send_at ||
            d.public === true ||
            (d.state && d.state !== 'DRAFT')
          )
            throw Error('Unverified draft')
          result = {
            provider: c.provider,
            remote_id: String(d.id),
            delivery_state: 'draft',
            publication_authorization: 'not_authorized',
            verified_link: null,
            provider_result_digest: digest(canonical(d)),
          }
        }
        if (c.provider === 'google_sheets') result = sheetsResult(a.id, result)
        if (a.id === 'google.gmail.labels.list')
          result = z
            .object({ labels: z.array(z.object({ id: z.string(), name: z.string() })).max(10000) })
            .parse(result)
        outcome = {
          status: 'confirmed',
          execution_id: ex,
          result,
          receipt: {
            connector_revision: revision,
            request_digest: 'sha256:' + hash,
            result_digest: 'sha256:' + digest(canonical(result)),
          },
        }
      }
    } catch (e) {
      changed = e instanceof ConnectionChanged
      const unsent = e instanceof DestinationRefused || e instanceof Unsent
      outcome = {
        // A refused destination was never contacted, so even a write is known not to have happened.
        // A reveal sends nothing anywhere, so a failed one is known not to have happened.
        status: effect && !unsent && !reveal ? 'ambiguous' : 'failed_safe',
        execution_id: ex,
        normalized_error:
          e instanceof ConnectorReadError
            ? { code: 'REQUEST_REFUSED', message: e.message }
            : e instanceof ArtifactFull
              ? { code: 'ARTIFACT_STORAGE_FULL', message: 'artifact_storage_full' }
              : e instanceof Unsent
                ? { code: e.code, message: e.message }
                : unsent
                  ? { code: 'DESTINATION_REFUSED', message: 'destination_refused' }
                  : e instanceof ConnectionChanged
                    ? { code: 'CONNECTION_CHANGED', message: 'connection_changed' }
                    : e instanceof GmailError || e instanceof ReadFailure
                      ? { code: e.code, message: e.message }
                      : gmail
                        ? { code: 'REQUEST_REFUSED', message: 'gmail_response_invalid' }
                        : providerFailure(e),
      }
    }
    // A body handed back is not kept: a repeat of the call answers with its status, headers and digest.
    const storedOutcome = reveal
      ? { ...outcome, result: outcome.result ? { fingerprint: outcome.result.fingerprint } : outcome.result }
      : (sourceOperation(a.id) || secretCall) && outcome.result
        ? {
            ...outcome,
            result: Object.fromEntries(
              Object.entries(outcome.result).filter(([key]) => key !== 'body_base64'),
            ),
          }
        : outcome
    if (a.id === 'loops.newsletter.create_upload' && storedOutcome.result?.upload_url) {
      const { upload_url, ...rest } = storedOutcome.result
      outcome = { ...outcome, result: { ...outcome.result } }
      storedOutcome.result = { ...rest, upload_url: null }
    }
    tx(() => {
      if (outcome.status === 'confirmed') {
        if (a.id === 'loops.newsletter.create_campaign')
          run(
            "INSERT OR REPLACE INTO loops_created VALUES(?,?,'campaign',?,?,NULL)",
            c.id,
            c.revision,
            outcome.result.remote_id,
            outcome.result.email_message_id ?? null,
          )
        if (a.id === 'loops.newsletter.create_upload')
          run(
            "INSERT OR REPLACE INTO loops_created VALUES(?,?,'upload',?,NULL,?)",
            c.id,
            c.revision,
            outcome.result.remote_id,
            now() + 3600000,
          )
        if (a.id === 'loops.newsletter.complete_upload')
          run(
            "DELETE FROM loops_created WHERE conn=? AND revision=? AND kind='upload' AND remote=?",
            c.id,
            c.revision,
            outcome.result.remote_id,
          )
      }
      run(
        'UPDATE runs SET state=?,outcome=? WHERE id=?',
        outcome.status,
        seal(storedOutcome, ex + '/outcome'),
        ex,
      )
      event(g.tenant, a.id + ' · ' + outcome.status, ex)
    })
    // The record is kept, so a repeat of the call is answered alike; the caller is told the connection moved.
    if (changed) fail(409, 'Connection changed')
    return outcome
  }
  api.post('/v1/operations/:operation', async (r, reply) => {
    const operation = (r.params as { operation: string }).operation
    // A revealed key is in this answer only: never cached, by a client or anything in between.
    if (operation === secretRevealOperation + ':invoke') reply.header('Cache-Control', 'no-store')
    return invokeOperation(r, operation)
  })
  // The literal route wins over the one above, so only this operation can be admitted with a larger body.
  api.post(
    '/v1/operations/' + secretCallOperation + '::invoke',
    { bodyLimit: Math.ceil((10 * 1048576) / 3) * 4 + envelopeBytes, onRequest: admitSecretCall },
    async (r) => invokeOperation(r, secretCallOperation + ':invoke'),
  )
  inbound(
    api,
    db,
    origin,
    (r) => {
      const s = session(r)
      if (s.role !== 'owner') fail(403, 'Owner required')
      if (r.method === 'POST') own(r, z.object({ connection_id: name }).parse(r.body).connection_id)
      return s.tenant
    },
    intakeBody,
    seal,
    open,
  )
  if (limits.engineBin) infrastructure = engines(db, limits.engineBin, feed.signal, feed.wakeAll)
  return api
}
