// An agent asks for a key by name; the owner approves once (or a standing rule of the owner's does); the agent's computer
// then receives the key, for one command or for a file that is deleted when the access ends.
//
// Who is asking is two proofs together: the enrolled computer's (`OpenPassword-Host`, its nonce accepted once) and the
// agent's signature over that same request (`OpenPassword-Agent`). An agent is a name and its own key. A rule names the
// key, so another key under the same agent name matches nothing and waits for the owner. No value is stored here, and
// none appears in an event, a view or a refusal: it is read from the vault item when it is issued.
//
// An item the owner has put under release signing rules is stricter: every use is approved (no standing rule), only the
// named computer and agent key can be approved for it, an approval ends at its first fetch or after ten minutes, and the
// answer names who approved.
//
// An item under those rules may also be a release signer: its Ed25519 key signs here, for the file whose digest the
// approved purpose names, and is never sent. The same one use delivers the rest of what a release needs.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { createPublicKey, createHash, randomUUID, sign, verify } from 'node:crypto'
import { z } from 'zod'
import { Refusal } from './refusal.ts'
import { digest } from './store.ts'
import { holdsSigningKey, releaseSigner } from './release-signing.ts'

// An unanswered request lapses after a day, so abandoned ones do not fill a computer's places for good.
export const secretAccessLimits = { waiting: 20, waitingMs: 86400000, maxHours: 720, signingMs: 600000 } as const

const agentName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/)
// What the agent calls the key. The owner chooses which item it is, so it need not be an item's title.
const keyName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\x00-\x1f\x7f‪-‮⁦-⁩]+$/)
const hours = z.number().int().min(1).max(secretAccessLimits.maxHours)
const agentKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const releaseReason = z.enum(['expired', 'revoked', 'dropped', 'unreachable'])

export const agentKeyFingerprint = (key: string) =>
  createHash('sha256')
    .update(Buffer.from(key, 'base64url'))
    .digest('hex')
    .slice(0, 16)
    .replace(/(.{4})(?!$)/g, '$1 ')

export type SecretAccessState = 'waiting' | 'approved' | 'denied' | 'revoked' | 'expired'
export type SecretAccessView = {
  id: string
  state: SecretAccessState
  name: string
  purpose: string
  agent: string
  key_fingerprint: string
  host: { id: string; label: string }
  hours: number
  item: { id: string; title: string } | null
  rule_id: string | null
  created_at: string
  expires_at: string | null
  delivered_at: string | null
  released: string | null
}
export type ReleaseRuleView = {
  agent: string
  key_fingerprint: string
  host: { id: string; label: string }
  signer: boolean
}
export type SecretRuleView = {
  id: string
  name: string
  agent: string
  key_fingerprint: string
  host: { id: string; label: string }
  item: { id: string; title: string } | null
  hours: number
  until: string | null
}

type Row = Record<string, unknown>
type Principal = { tenant: string; role: string }

export function secretAccess(
  api: FastifyInstance,
  db: DatabaseSync,
  broker: {
    origin: string
    host: (r: FastifyRequest) => Row | undefined
    session: (r: FastifyRequest) => Principal
    actor: (id: string) => void
    event: (tenant: string, action: string, subject: string) => void
    tx: <T>(fn: () => T) => T
    open: (envelope: string, id: string) => unknown
    // The workspace's emergency stop: while it is on, no key leaves.
    paused: (tenant: string) => boolean
  },
) {
  db.exec(`CREATE TABLE IF NOT EXISTS secret_access(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,host TEXT NOT NULL,agent TEXT NOT NULL,key TEXT NOT NULL,name TEXT NOT NULL,purpose TEXT NOT NULL,hours INTEGER NOT NULL,state TEXT NOT NULL,item TEXT,rule TEXT,created INTEGER NOT NULL,decided INTEGER,expires INTEGER,delivered INTEGER,released TEXT);
    CREATE INDEX IF NOT EXISTS secret_access_agent ON secret_access(host,key,name);
    CREATE INDEX IF NOT EXISTS secret_access_tenant ON secret_access(tenant,state);
    CREATE TABLE IF NOT EXISTS secret_rules(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,host TEXT NOT NULL,agent TEXT NOT NULL,key TEXT NOT NULL,name TEXT NOT NULL,item TEXT NOT NULL,hours INTEGER NOT NULL,expires INTEGER,created INTEGER NOT NULL,UNIQUE(host,key,agent,name));
    CREATE TABLE IF NOT EXISTS item_release_rules(item TEXT PRIMARY KEY,tenant TEXT NOT NULL,host TEXT NOT NULL,agent TEXT NOT NULL,key TEXT NOT NULL,created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS release_signers(item TEXT PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS release_signer_ruleless AFTER DELETE ON item_release_rules BEGIN DELETE FROM release_signers WHERE item=OLD.item; END;
    CREATE TABLE IF NOT EXISTS secret_approvers(access TEXT PRIMARY KEY,approver TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS release_rules_item_deleted AFTER DELETE ON items BEGIN DELETE FROM item_release_rules WHERE item=OLD.id; END;`)
  const { event, tx } = broker
  function fail(status: number, message: string): never {
    throw new Refusal(status, message)
  }
  const iso = (v: unknown) => (v ? new Date(Number(v)).toISOString() : null)
  const hostOf = (tenant: unknown, host: unknown) =>
    db
      .prepare('SELECT label FROM cli_hosts WHERE id=? AND tenant=? AND revoked=0')
      .get(String(host), String(tenant))
  const itemOf = (tenant: unknown, item: unknown) =>
    item
      ? db
          .prepare('SELECT id,title,envelope FROM items WHERE id=? AND tenant=?')
          .get(String(item), String(tenant))
      : undefined
  const releaseRules = (item: unknown) =>
    item ? db.prepare('SELECT * FROM item_release_rules WHERE item=?').get(String(item)) : undefined
  const signs = (item: unknown) => !!db.prepare('SELECT 1 FROM release_signers WHERE item=?').get(String(item))
  const boundTo = (rules: Row, row: Row) => rules.host === row.host && rules.key === row.key
  const approvedBy = (access: unknown) =>
    String(db.prepare('SELECT approver FROM secret_approvers WHERE access=?').get(String(access))?.approver ?? '')
  // Whether an approved access still hands out its key: not past its end, its computer still connected and its item
  // still in the vault.
  function stateOf(row: Row): SecretAccessState {
    if (row.state === 'waiting' && Number(row.created) + secretAccessLimits.waitingMs <= Date.now())
      return 'expired'
    if (row.state !== 'approved') return row.state as SecretAccessState
    if (Number(row.expires) <= Date.now()) return 'expired'
    if (!hostOf(row.tenant, row.host) || !itemOf(row.tenant, row.item)) return 'revoked'
    return 'approved'
  }
  function view(row: Row): SecretAccessView {
    const host = hostOf(row.tenant, row.host),
      item = itemOf(row.tenant, row.item)
    return {
      id: String(row.id),
      state: stateOf(row),
      name: String(row.name),
      purpose: String(row.purpose),
      agent: String(row.agent),
      key_fingerprint: agentKeyFingerprint(String(row.key)),
      host: { id: String(row.host), label: host ? String(host.label) : '' },
      hours: Number(row.hours),
      item: item ? { id: String(item.id), title: String(item.title) } : null,
      rule_id: row.rule ? String(row.rule) : null,
      created_at: iso(row.created)!,
      expires_at: iso(row.expires),
      delivered_at: iso(row.delivered),
      released: row.released ? String(row.released) : null,
    }
  }
  function ruleView(row: Row): SecretRuleView {
    const host = hostOf(row.tenant, row.host),
      item = itemOf(row.tenant, row.item)
    return {
      id: String(row.id),
      name: String(row.name),
      agent: String(row.agent),
      key_fingerprint: agentKeyFingerprint(String(row.key)),
      host: { id: String(row.host), label: host ? String(host.label) : '' },
      item: item ? { id: String(item.id), title: String(item.title) } : null,
      hours: Number(row.hours),
      until: iso(row.expires),
    }
  }

  // ---- The agent's side ----

  // The computer's proof, then the agent's signature over that exact proof and body, so neither can be replayed or moved
  // to another request.
  function caller(r: FastifyRequest, key: string) {
    const host = broker.host(r) ?? fail(403, 'Approved host required')
    const signature = r.headers['openpassword-agent']
    if (typeof signature !== 'string' || !/^[\w-]{86}$/.test(signature)) fail(403, 'Agent signature required')
    const body = r.body === undefined ? '' : JSON.stringify(r.body)
    const message = [
      'OpenPassword.agent.1',
      broker.origin,
      r.method,
      r.url,
      digest(body),
      String(r.headers['openpassword-host']),
    ].join('\n')
    let good = false
    try {
      good = verify(
        null,
        Buffer.from(message),
        createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: key } }),
        Buffer.from(signature, 'base64url'),
      )
    } catch {
      good = false
    }
    if (!good) fail(403, 'Agent signature refused')
    broker.actor(String(host.id))
    return host
  }
  const id = z.object({ id: z.string().uuid() })
  // The request this agent made. Another agent's, or another computer's, is answered as if it did not exist.
  function own(r: FastifyRequest) {
    const host = broker.host(r) ?? fail(403, 'Approved host required')
    const row = db
      .prepare('SELECT * FROM secret_access WHERE id=? AND host=?')
      .get(id.parse(r.params).id, String(host.id))
    if (!row) fail(404, 'No such request for this agent')
    try {
      caller(r, String(row.key))
    } catch (e) {
      if (e instanceof Refusal && e.message.startsWith('Agent signature'))
        fail(404, 'No such request for this agent')
      throw e
    }
    return row
  }
  const answer = (row: Row) => ({
    id: String(row.id),
    state: stateOf(row),
    expires_at: iso(row.expires),
    approve_url: broker.origin + '/approvals',
    ...(stateOf(row) === 'approved' && releaseRules(row.item) ? { approved_by: approvedBy(row.id) } : {}),
  })

  api.post('/v1/secrets/requests', async (r) => {
    const b = z
      .object({ agent: agentName, key: agentKey, name: keyName, purpose: z.string().trim().min(1).max(200), hours })
      .strict()
      .parse(r.body)
    const host = caller(r, b.key),
      tenant = String(host.tenant),
      hostId = String(host.id)
    return tx(() => {
      // The same agent asking for the same name again is the same request while it waits or its access is live.
      const earlier = db
        .prepare(
          "SELECT * FROM secret_access WHERE host=? AND key=? AND agent=? AND name=? AND state IN ('waiting','approved') ORDER BY created DESC",
        )
        .get(hostId, b.key, b.agent, b.name)
      // An approval of a signing key is for the purpose the owner read, so another purpose is another request.
      const superseded =
        earlier && stateOf(earlier) === 'approved' && releaseRules(earlier.item) && earlier.purpose !== b.purpose
      if (superseded) {
        db.prepare("UPDATE secret_access SET state='revoked',decided=? WHERE id=?").run(Date.now(), String(earlier.id))
        event(tenant, 'Key access replaced by a new request', String(earlier.id))
      }
      if (earlier && !superseded && ['waiting', 'approved'].includes(stateOf(earlier))) {
        if (earlier.state === 'waiting')
          db.prepare('UPDATE secret_access SET purpose=?,hours=? WHERE id=?').run(
            b.purpose,
            b.hours,
            String(earlier.id),
          )
        return answer(db.prepare('SELECT * FROM secret_access WHERE id=?').get(String(earlier.id))!)
      }
      const rule = db
        .prepare(
          'SELECT * FROM secret_rules WHERE tenant=? AND host=? AND key=? AND agent=? AND name=? AND (expires IS NULL OR expires>?)',
        )
        .get(tenant, hostId, b.key, b.agent, b.name, Date.now())
      const standing = rule && itemOf(tenant, rule.item) && !releaseRules(rule.item) ? rule : undefined
      if (!standing) {
        const waiting = db
          .prepare("SELECT count(*) AS n FROM secret_access WHERE host=? AND state='waiting' AND created>?")
          .get(hostId, Date.now() - secretAccessLimits.waitingMs)
        if (Number(waiting?.n) >= secretAccessLimits.waiting)
          fail(429, 'This computer already has ' + secretAccessLimits.waiting + ' key requests waiting for the owner')
      }
      const access = randomUUID(),
        now = Date.now()
      // A rule's own end date also ends what it approves.
      const expires = standing
        ? Math.min(
            now + Math.min(b.hours, Number(standing.hours)) * 3600000,
            standing.expires ? Number(standing.expires) : Infinity,
          )
        : null
      db.prepare('INSERT INTO secret_access VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)').run(
        access,
        tenant,
        hostId,
        b.agent,
        b.key,
        b.name,
        b.purpose,
        b.hours,
        standing ? 'approved' : 'waiting',
        standing ? String(standing.item) : null,
        standing ? String(standing.id) : null,
        now,
        standing ? now : null,
        expires,
      )
      event(tenant, standing ? 'Key request approved by a standing rule' : 'Key requested', access)
      return answer(db.prepare('SELECT * FROM secret_access WHERE id=?').get(access)!)
    })
  })
  api.post('/v1/secrets/requests/:id/status', async (r) => {
    z.object({}).strict().parse(r.body ?? {})
    return answer(own(r))
  })
  api.post('/v1/secrets/requests/:id/issue', async (r: FastifyRequest, reply: FastifyReply) => {
    const b = z.object({ delivery: z.enum(['command', 'file']) }).strict().parse(r.body)
    const row = own(r)
    reply.header('Cache-Control', 'no-store')
    return tx(() => {
      if (broker.paused(String(row.tenant))) fail(423, 'Workspace dispatch paused')
      const rules = releaseRules(row.item)
      if (rules && row.delivered) fail(409, 'This approval was for one use and it has been used. Ask again')
      const state = stateOf(row)
      if (state !== 'approved') fail(409, 'This access is ' + state + ', so the key is not sent')
      if (rules && !boundTo(rules, row)) fail(409, 'This key is bound to another computer or agent key')
      if (rules && b.delivery === 'file') fail(409, 'This key is for one command and is never written to a file')
      const item = itemOf(row.tenant, row.item)!
      const value = broker.open(String(item.envelope), String(item.id))
      if (typeof value !== 'string') fail(409, 'The key is not available')
      if (signs(row.item) || holdsSigningKey(value)) fail(409, 'This key signs inside OpenPassword and is never sent')
      const now = Date.now()
      if (rules) {
        // One statement claims the single use and ends the access, so two fetches cannot both have it.
        const claimed = db
          .prepare('UPDATE secret_access SET delivered=?,expires=? WHERE id=? AND delivered IS NULL')
          .run(now, now, String(row.id)).changes
        if (!claimed) fail(409, 'This approval was for one use and it has been used. Ask again')
      } else db.prepare('UPDATE secret_access SET delivered=?,released=NULL WHERE id=?').run(now, String(row.id))
      event(
        String(row.tenant),
        b.delivery === 'file' ? 'Key delivered to a file' : 'Key delivered to a command',
        String(row.id),
      )
      return { value, expires_at: iso(row.expires), ...(rules ? { approved_by: approvedBy(row.id) } : {}) }
    })
  })
  // The whole client file goes up in one body, so this route alone takes a large one.
  api.post('/v1/secrets/requests/:id/sign', { bodyLimit: 4194304 }, async (r: FastifyRequest, reply: FastifyReply) => {
    const b = z
      .object({ content: z.string().min(4).regex(/^[A-Za-z0-9+/]+={0,2}$/) })
      .strict()
      .parse(r.body)
    const row = own(r)
    reply.header('Cache-Control', 'no-store')
    return tx(() => {
      if (broker.paused(String(row.tenant))) fail(423, 'Workspace dispatch paused')
      const rules = releaseRules(row.item)
      if (row.delivered) fail(409, 'This approval was for one use and it has been used. Ask again')
      const state = stateOf(row)
      if (state !== 'approved') fail(409, 'This access is ' + state + ', so nothing is signed')
      if (!rules || !signs(row.item)) fail(409, 'This item is not a release signer')
      if (!boundTo(rules, row)) fail(409, 'This key is bound to another computer or agent key')
      const content = Buffer.from(b.content, 'base64'),
        sha256 = createHash('sha256').update(content).digest('hex')
      // Computed here, so the approval covers these bytes whatever the signer says it is signing.
      if (!String(row.purpose).split(/[^0-9a-f]+/).includes(sha256))
        fail(409, 'The approved purpose does not name the SHA-256 of this file')
      const item = itemOf(row.tenant, row.item)!
      const signer = releaseSigner(broker.open(String(item.envelope), String(item.id)))
      if (typeof signer === 'string') return fail(409, signer)
      const signature = sign(null, content, signer.key).toString('base64')
      const now = Date.now()
      const claimed = db
        .prepare('UPDATE secret_access SET delivered=?,expires=? WHERE id=? AND delivered IS NULL')
        .run(now, now, String(row.id)).changes
      if (!claimed) fail(409, 'This approval was for one use and it has been used. Ask again')
      event(String(row.tenant), 'Release signed, sha256:' + sha256, String(row.id))
      const d = signer.deliver
      // Named one by one: nothing else in the value can reach an answer.
      return {
        signature,
        sha256,
        approved_by: approvedBy(row.id),
        deliver: {
          apple_p12: d.apple_p12,
          apple_p12_password: d.apple_p12_password,
          notary_key: d.notary_key,
          notary_key_id: d.notary_key_id,
          notary_issuer: d.notary_issuer,
        },
      }
    })
  })
  api.post('/v1/secrets/requests/:id/release', async (r) => {
    const { reason } = z.object({ reason: releaseReason }).strict().parse(r.body)
    const row = own(r)
    return tx(() => {
      // Only a file that was delivered can have been deleted; the delivery's own event says whether one was.
      if (!db.prepare("SELECT 1 FROM events WHERE subject=? AND action='Key delivered to a file'").get(String(row.id)))
        return { ok: true }
      db.prepare('UPDATE secret_access SET released=? WHERE id=?').run(reason, String(row.id))
      event(String(row.tenant), 'Key file deleted: ' + reason, String(row.id))
      return { ok: true }
    })
  })

  // ---- The owner's side ----

  function owner(r: FastifyRequest) {
    const s = broker.session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    return s
  }
  const find = (r: FastifyRequest, tenant: string) =>
    db.prepare('SELECT * FROM secret_access WHERE id=? AND tenant=?').get(id.parse(r.params).id, tenant) ??
    fail(404, 'This request is not in this workspace')
  const list = (tenant: string) => ({
    requests: db
      .prepare('SELECT * FROM secret_access WHERE tenant=? ORDER BY created DESC LIMIT 100')
      .all(tenant)
      .map(view),
    rules: db.prepare('SELECT * FROM secret_rules WHERE tenant=? ORDER BY created').all(tenant).map(ruleView),
    items: db
      .prepare('SELECT id,title,username FROM items WHERE tenant=? ORDER BY title')
      .all(tenant)
      .map((i) => ({
        id: String(i.id),
        title: String(i.title),
        username: String(i.username),
        release_rules: releaseRuleView(tenant, i.id),
      })),
  })
  function releaseRuleView(tenant: string, item: unknown): ReleaseRuleView | null {
    const rules = releaseRules(item)
    if (!rules) return null
    const host = hostOf(tenant, rules.host)
    return {
      agent: String(rules.agent),
      key_fingerprint: agentKeyFingerprint(String(rules.key)),
      host: { id: String(rules.host), label: host ? String(host.label) : '' },
      signer: signs(item),
    }
  }
  // Putting an item under the rules, or taking it out, ends everything granted under the other terms.
  function endGrants(tenant: string, item: string) {
    for (const rule of db.prepare('SELECT id FROM secret_rules WHERE item=?').all(item)) {
      db.prepare('DELETE FROM secret_rules WHERE id=?').run(String(rule.id))
      event(tenant, 'Standing key rule removed', String(rule.id))
    }
    for (const row of db
      .prepare("SELECT id FROM secret_access WHERE item=? AND state='approved' AND expires>?")
      .all(item, Date.now())) {
      db.prepare("UPDATE secret_access SET state='revoked',decided=? WHERE id=?").run(Date.now(), String(row.id))
      event(tenant, 'Key access revoked', String(row.id))
    }
  }
  function addRule(tenant: string, from: Row, name: string, item: string, maxHours: number, until: number | null) {
    const rule = randomUUID()
    db.prepare(
      'INSERT INTO secret_rules VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(host,key,agent,name) DO UPDATE SET id=excluded.id,item=excluded.item,hours=excluded.hours,expires=excluded.expires',
    ).run(
      rule,
      tenant,
      String(from.host),
      String(from.agent),
      String(from.key),
      name,
      item,
      maxHours,
      until,
      Date.now(),
    )
    event(tenant, 'Standing key rule added', rule)
    return rule
  }

  api.get('/admin/secret-access', async (r) => list(owner(r).tenant))
  api.post('/admin/secret-access/:id/approve', async (r) => {
    const s = owner(r),
      b = z
        .object({
          item_id: z.string().min(1).max(100),
          hours,
          // What the owner was shown: the agent may ask again with another purpose or length while the page is open.
          shown_purpose: z.string().max(200),
          always: z.boolean().optional(),
        })
        .strict()
        .parse(r.body)
    return tx(() => {
      const row = find(r, s.tenant)
      if (stateOf(row) !== 'waiting') fail(409, 'This request has ended or has already been decided')
      if (row.purpose !== b.shown_purpose)
        fail(409, 'This is not the request you were shown. Reload the page')
      if (!hostOf(s.tenant, row.host)) fail(409, 'The computer that asked has been removed')
      if (!itemOf(s.tenant, b.item_id)) fail(404, 'Item unavailable')
      const rules = releaseRules(b.item_id)
      if (rules && b.always) fail(409, 'This key asks every time: it cannot be always allowed')
      if (rules && !boundTo(rules, row)) fail(409, 'This key is bound to another computer or agent key')
      const now = Date.now()
      // A record of who approved: the owner's sign-in name where there is one.
      const name = db.prepare("SELECT username FROM profile_password WHERE id='owner'").get()?.username
      db.prepare('INSERT OR REPLACE INTO secret_approvers VALUES(?,?)').run(String(row.id), String(name ?? 'owner'))
      const rule = b.always ? addRule(s.tenant, row, String(row.name), b.item_id, b.hours, null) : null
      db.prepare("UPDATE secret_access SET state='approved',item=?,hours=?,decided=?,expires=?,rule=? WHERE id=?").run(
        b.item_id,
        b.hours,
        now,
        now + (rules ? secretAccessLimits.signingMs : b.hours * 3600000),
        rule,
        String(row.id),
      )
      event(s.tenant, 'Key request approved', String(row.id))
      return view(find(r, s.tenant))
    })
  })
  api.post('/admin/secret-access/:id/deny', async (r) => {
    const s = owner(r)
    z.object({}).strict().parse(r.body ?? {})
    return tx(() => {
      const row = find(r, s.tenant)
      if (row.state !== 'waiting') fail(409, 'This request has already been decided')
      db.prepare("UPDATE secret_access SET state='denied',decided=? WHERE id=?").run(Date.now(), String(row.id))
      event(s.tenant, 'Key request refused', String(row.id))
      return { state: 'denied' }
    })
  })
  // Ends an access. A rule that would approve the same agent and name again goes with it, or the next ask would undo
  // the revoke unseen.
  api.post('/admin/secret-access/:id/revoke', async (r) => {
    const s = owner(r)
    z.object({}).strict().parse(r.body ?? {})
    return tx(() => {
      const row = find(r, s.tenant)
      if (row.state !== 'approved') fail(409, 'There is no access to revoke')
      db.prepare("UPDATE secret_access SET state='revoked',decided=? WHERE id=?").run(Date.now(), String(row.id))
      const rules = db
        .prepare('DELETE FROM secret_rules WHERE host=? AND key=? AND agent=? AND name=?')
        .run(String(row.host), String(row.key), String(row.agent), String(row.name)).changes
      event(s.tenant, 'Key access revoked', String(row.id))
      return { state: 'revoked', rule_removed: !!rules, delivered: !!row.delivered }
    })
  })
  // A standing rule for an agent the owner has approved before (its key is the one approved), for any name.
  api.post('/admin/secret-rules', async (r) => {
    const s = owner(r),
      b = z
        .object({
          access_id: z.string().uuid(),
          name: keyName,
          item_id: z.string().min(1).max(100),
          hours,
          days: z.number().int().min(1).max(3650).optional(),
        })
        .strict()
        .parse(r.body)
    return tx(() => {
      const from =
        db
          .prepare("SELECT * FROM secret_access WHERE id=? AND tenant=? AND state IN ('approved','revoked')")
          .get(b.access_id, s.tenant) ?? fail(404, 'Choose an agent you have approved before')
      if (!hostOf(s.tenant, from.host)) fail(409, 'That computer has been removed')
      if (!itemOf(s.tenant, b.item_id)) fail(404, 'Item unavailable')
      if (releaseRules(b.item_id)) fail(409, 'This key asks every time: it cannot have a standing rule')
      const rule = addRule(
        s.tenant,
        from,
        b.name,
        b.item_id,
        b.hours,
        b.days ? Date.now() + b.days * 86400000 : null,
      )
      return ruleView(db.prepare('SELECT * FROM secret_rules WHERE id=?').get(rule)!)
    })
  })
  // Removing a rule stops it approving. With `revoke`, what it approved ends too.
  api.delete('/admin/secret-rules/:id', async (r) => {
    const s = owner(r),
      { revoke } = z.object({ revoke: z.enum(['true', 'false']).optional() }).strict().parse(r.query)
    return tx(() => {
      const rule =
        db.prepare('SELECT * FROM secret_rules WHERE id=? AND tenant=?').get(id.parse(r.params).id, s.tenant) ??
        fail(404, 'Rule unavailable')
      db.prepare('DELETE FROM secret_rules WHERE id=?').run(String(rule.id))
      event(s.tenant, 'Standing key rule removed', String(rule.id))
      if (revoke === 'true')
        for (const row of db
          .prepare("SELECT id FROM secret_access WHERE rule=? AND state='approved'")
          .all(String(rule.id))) {
          db.prepare("UPDATE secret_access SET state='revoked',decided=? WHERE id=?").run(Date.now(), String(row.id))
          event(s.tenant, 'Key access revoked', String(row.id))
        }
      return { ok: true }
    })
  })

  // Release signing rules for an item. The computer and agent key are those of a request the owner has seen.
  api.put('/admin/secret-items/:id/rules', async (r) => {
    const s = owner(r),
      item = z.object({ id: z.string().min(1).max(100) }).parse(r.params).id,
      { access_id, signer } = z
        .object({ access_id: z.string().uuid(), signer: z.boolean().default(false) })
        .strict()
        .parse(r.body)
    return tx(() => {
      const held = itemOf(s.tenant, item) ?? fail(404, 'Item unavailable')
      if (signer) {
        // An item's value cannot be edited, so what is checked here is what will be used.
        const checked = releaseSigner(broker.open(String(held.envelope), String(held.id)))
        if (typeof checked === 'string') fail(422, checked)
      }
      // An agent access would use or reveal the key under its own terms, to whoever holds that access.
      if (db.prepare('SELECT 1 FROM connection_items l JOIN connections c ON c.id=l.conn WHERE l.item=?').get(item))
        fail(409, 'A connection uses this item. Store the signing key as an item of its own')
      const from =
        db.prepare('SELECT * FROM secret_access WHERE id=? AND tenant=?').get(access_id, s.tenant) ??
        fail(404, 'Choose a computer and agent that has asked for a key')
      if (!hostOf(s.tenant, from.host)) fail(409, 'That computer has been removed')
      db.prepare('INSERT OR REPLACE INTO item_release_rules VALUES(?,?,?,?,?,?)').run(
        item,
        s.tenant,
        String(from.host),
        String(from.agent),
        String(from.key),
        Date.now(),
      )
      db.prepare('DELETE FROM release_signers WHERE item=?').run(item)
      if (signer) db.prepare('INSERT INTO release_signers VALUES(?)').run(item)
      endGrants(s.tenant, item)
      event(s.tenant, signer ? 'Release signer set' : 'Release signing rules set', item)
      return releaseRuleView(s.tenant, item)
    })
  })
  api.delete('/admin/secret-items/:id/rules', async (r) => {
    const s = owner(r),
      item = z.object({ id: z.string().min(1).max(100) }).parse(r.params).id
    return tx(() => {
      const removed = db.prepare('DELETE FROM item_release_rules WHERE item=? AND tenant=?').run(item, s.tenant)
      if (!removed.changes) fail(404, 'That item has no release signing rules')
      endGrants(s.tenant, item)
      event(s.tenant, 'Release signing rules removed', item)
      return { ok: true }
    })
  })

  return {
    // Whether an item is under release signing rules, so that no other way of using it is opened.
    restricted: (item: string) => !!releaseRules(item),
    holdsSigningKey,
    // The requests waiting for this owner, for the Approvals list and its count.
    waiting: (tenant: string) =>
      db
        .prepare("SELECT * FROM secret_access WHERE tenant=? AND state='waiting' AND created>? ORDER BY created")
        .all(tenant, Date.now() - secretAccessLimits.waitingMs)
        .map(view),
  }
}
