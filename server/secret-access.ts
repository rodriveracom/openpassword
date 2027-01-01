import { categories } from './item-fields.ts'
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
//
// A use of an item under those rules is recorded for good: the request then reads `used`, and the computer and agent that
// asked can read a receipt of it. A purpose that ends in a file's SHA-256 is a request of its own for each such purpose,
// so asking to sign one file never replaces what is waiting or approved for another.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { createPublicKey, createHash, randomUUID, sign, verify } from 'node:crypto'
import { z } from 'zod'
import { Refusal } from './refusal.ts'
import { digest } from './store.ts'
import { holdsSigningKey, releaseSigner } from './release-signing.ts'

// A request may be for a login: the item's username is then sent beside its value. The owner is told so and confirms it,
// only a rule made for a login approves one without asking, and a release signing key is never one. What marks them is
// kept in tables of their own, so an earlier release still reads the others and never sends a username.
//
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

import type { SecretAccessState, SecretAccessView, ReleaseRuleView, SecretRuleView } from '../contracts/console/approval-views.ts'
export type { SecretAccessState, SecretAccessView, ReleaseRuleView, SecretRuleView } from '../contracts/console/approval-views.ts'
export const releaseReceiptSchema = 'openpassword.release-receipt/1'
// The end `openpassword secret sign` puts on a purpose.
const namesFile = (purpose: unknown) => /(^| )sha256:[0-9a-f]{64}$/.test(String(purpose))
// The same test on the `purpose` column.
const namesFileSql = `((length(purpose)=71 OR substr(purpose,-72,1)=' ') AND substr(purpose,-71,7)='sha256:' AND substr(purpose,-64) NOT GLOB '*[^0-9a-f]*')`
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
    CREATE INDEX IF NOT EXISTS secret_access_purpose ON secret_access(host,key,agent,name,purpose);
    CREATE TABLE IF NOT EXISTS secret_rules(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,host TEXT NOT NULL,agent TEXT NOT NULL,key TEXT NOT NULL,name TEXT NOT NULL,item TEXT NOT NULL,hours INTEGER NOT NULL,expires INTEGER,created INTEGER NOT NULL,UNIQUE(host,key,agent,name));
    CREATE INDEX IF NOT EXISTS secret_access_by_item ON secret_access(item,state,expires);
    CREATE INDEX IF NOT EXISTS secret_rules_by_item ON secret_rules(item);
    CREATE TABLE IF NOT EXISTS item_release_rules(item TEXT PRIMARY KEY,tenant TEXT NOT NULL,host TEXT NOT NULL,agent TEXT NOT NULL,key TEXT NOT NULL,created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS release_signers(item TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS secret_logins(access TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS secret_rule_logins(rule TEXT PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS login_rule_deleted AFTER DELETE ON secret_rules BEGIN DELETE FROM secret_rule_logins WHERE rule=OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS login_rule_replaced AFTER UPDATE OF id ON secret_rules BEGIN DELETE FROM secret_rule_logins WHERE rule=OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS release_signer_ruleless AFTER DELETE ON item_release_rules BEGIN DELETE FROM release_signers WHERE item=OLD.item; END;
    CREATE TABLE IF NOT EXISTS secret_approvers(access TEXT PRIMARY KEY,approver TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS release_uses(access TEXT PRIMARY KEY,action TEXT NOT NULL,sha256 TEXT,approver TEXT NOT NULL,approved INTEGER NOT NULL,used INTEGER NOT NULL);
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
          .prepare('SELECT id,title,username,envelope FROM items WHERE id=? AND tenant=?')
          .get(String(item), String(tenant))
      : undefined
  const releaseRules = (item: unknown) =>
    item ? db.prepare('SELECT * FROM item_release_rules WHERE item=?').get(String(item)) : undefined
  const signs = (item: unknown) => !!db.prepare('SELECT 1 FROM release_signers WHERE item=?').get(String(item))
  const isLogin = (access: unknown) => !!db.prepare('SELECT 1 FROM secret_logins WHERE access=?').get(String(access))
  const loginRule = (rule: unknown) => !!db.prepare('SELECT 1 FROM secret_rule_logins WHERE rule=?').get(String(rule))
  const boundTo = (rules: Row, row: Row) => rules.host === row.host && rules.key === row.key
  const approvedBy = (access: unknown) =>
    String(db.prepare('SELECT approver FROM secret_approvers WHERE access=?').get(String(access))?.approver ?? '')
  const useOf = (access: unknown) => db.prepare('SELECT * FROM release_uses WHERE access=?').get(String(access))
  // What was spent, and on whose approval. Written in the transaction that claims the one use; `decided` is copied
  // because a later revoke overwrites it.
  const recordUse = (row: Row, action: 'signed' | 'delivered', sha256: string | null, now: number) =>
    db
      .prepare('INSERT INTO release_uses VALUES(?,?,?,?,?,?)')
      .run(String(row.id), action, sha256, approvedBy(row.id), Number(row.decided), now)
  // Whether an approved access still hands out its key: not past its end, its computer still connected and its item
  // still in the vault.
  function stateOf(row: Row): SecretAccessState {
    if (useOf(row.id)) return 'used'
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
      host_connected: !!host,
      hours: Number(row.hours),
      item: item ? { id: String(item.id), title: String(item.title) } : null,
      rule_id: row.rule ? String(row.rule) : null,
      created_at: iso(row.created)!,
      expires_at: iso(row.expires),
      delivered_at: iso(row.delivered),
      released: row.released ? String(row.released) : null,
      login: isLogin(row.id),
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
      login: loginRule(row.id),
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
      .object({
        agent: agentName,
        key: agentKey,
        name: keyName,
        purpose: z.string().trim().min(1).max(200),
        hours,
        login: z.literal(true).optional(),
      })
      .strict()
      .parse(r.body)
    const host = caller(r, b.key),
      tenant = String(host.tenant),
      hostId = String(host.id)
    return tx(() => {
      // The same agent asking for the same name again is the same request while it waits or its access is live. A
      // purpose that names a file matches only itself.
      // Chosen in the database: spent and lapsed requests stay there for good, and are not read to be passed over.
      // A request for a login and one for the value alone are never the same request.
      const sameAsk =
        'SELECT * FROM secret_access WHERE host=? AND key=? AND agent=? AND name=? AND ' +
        (b.login ? '' : 'NOT ') +
        'EXISTS(SELECT 1 FROM secret_logins l WHERE l.access=secret_access.id)'
      const earlier = namesFile(b.purpose)
        ? db
            .prepare(
              sameAsk +
                " AND purpose=? AND ((state='waiting' AND created>?) OR (state='approved' AND expires>?)) ORDER BY created DESC",
            )
            .all(hostId, b.key, b.agent, b.name, b.purpose, Date.now() - secretAccessLimits.waitingMs, Date.now())
            .find((row) => ['waiting', 'approved'].includes(stateOf(row)))
        : db
            .prepare(
              sameAsk + " AND state IN ('waiting','approved') AND NOT " + namesFileSql + ' ORDER BY created DESC LIMIT 1',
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
      const ruled = rule ? itemOf(tenant, rule.item) : undefined
      // A rule for the value alone never sends a username.
      const standing =
        rule && ruled && !releaseRules(rule.item) && (!b.login || (loginRule(rule.id) && ruled.username)) ? rule : undefined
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
      if (b.login) db.prepare('INSERT INTO secret_logins VALUES(?)').run(access)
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
    const authenticated = own(r)
    reply.header('Cache-Control', 'no-store')
    return tx(() => {
      // A committed edit may have revoked the grant since authentication.
      const row = db.prepare('SELECT * FROM secret_access WHERE id=? AND host=? AND key=?')
        .get(String(authenticated.id), String(authenticated.host), String(authenticated.key)) ?? fail(404, 'Request unavailable')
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
      const login = isLogin(row.id)
      if (login && rules) fail(409, 'A release signing key is not sent as a login')
      if (login && !item.username) fail(409, 'This item has no username')
      const now = Date.now()
      if (rules) {
        // One statement claims the single use and ends the access, so two fetches cannot both have it.
        const claimed = db
          .prepare('UPDATE secret_access SET delivered=?,expires=? WHERE id=? AND delivered IS NULL')
          .run(now, now, String(row.id)).changes
        if (!claimed) fail(409, 'This approval was for one use and it has been used. Ask again')
        recordUse(row, 'delivered', null, now)
      } else db.prepare('UPDATE secret_access SET delivered=?,released=NULL WHERE id=?').run(now, String(row.id))
      event(
        String(row.tenant),
        b.delivery === 'file' ? 'Key delivered to a file' : 'Key delivered to a command',
        String(row.id),
      )
      if (login) event(String(row.tenant), 'Username sent with the key', String(row.id))
      return {
        value,
        ...(login ? { username: String(item.username) } : {}),
        expires_at: iso(row.expires),
        ...(rules ? { approved_by: approvedBy(row.id) } : {}),
      }
    })
  })
  // The whole client file goes up in one body, so this route alone takes a large one.
  api.post('/v1/secrets/requests/:id/sign', { bodyLimit: 4194304 }, async (r: FastifyRequest, reply: FastifyReply) => {
    const b = z
      .object({ content: z.string().min(4).regex(/^[A-Za-z0-9+/]+={0,2}$/) })
      .strict()
      .parse(r.body)
    const authenticated = own(r)
    reply.header('Cache-Control', 'no-store')
    return tx(() => {
      // A committed edit may have revoked the grant since authentication.
      const row = db.prepare('SELECT * FROM secret_access WHERE id=? AND host=? AND key=?')
        .get(String(authenticated.id), String(authenticated.host), String(authenticated.key)) ?? fail(404, 'Request unavailable')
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
      recordUse(row, 'signed', sha256, now)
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
  // What became of a request, for the computer and agent that made it: after a lost answer, whether its one use was
  // spent, on which file and on whose approval. No key, delivered value or signature is in it.
  api.post('/v1/secrets/requests/:id/receipt', async (r) => {
    z.object({}).strict().parse(r.body ?? {})
    const row = own(r),
      use = useOf(row.id)
    return {
      schema: releaseReceiptSchema,
      id: String(row.id),
      state: stateOf(row),
      name: String(row.name),
      purpose: String(row.purpose),
      agent: String(row.agent),
      key_fingerprint: agentKeyFingerprint(String(row.key)),
      host: String(row.host),
      requested_at: iso(row.created),
      use: use
        ? {
            action: String(use.action),
            sha256: use.sha256 ? String(use.sha256) : null,
            approved_by: String(use.approver),
            approved_at: iso(use.approved),
            used_at: iso(use.used),
          }
        : null,
    }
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
  // This projection is only a display hint. Older writers also fire the
  // triggers, including on replacement. Never trust the hint at authorization.
  db.exec(`
    CREATE TABLE IF NOT EXISTS item_derived_state(
      item TEXT PRIMARY KEY, has_signing_doc INTEGER NOT NULL CHECK(has_signing_doc IN (0,1)));
    CREATE TRIGGER IF NOT EXISTS op_item_insert AFTER INSERT ON items BEGIN
      DELETE FROM item_derived_state WHERE item=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS op_item_delete AFTER DELETE ON items BEGIN
      DELETE FROM item_derived_state WHERE item=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS op_item_changed AFTER UPDATE OF id,envelope ON items
    WHEN OLD.envelope IS NOT NEW.envelope OR OLD.id IS NOT NEW.id BEGIN
      DELETE FROM item_derived_state WHERE item IN (OLD.id,NEW.id);
    END;
  `)
  const project = db.prepare('INSERT OR REPLACE INTO item_derived_state VALUES (?,?)')
  function indexValue(item: string, value: unknown) {
    project.run(item, Number(holdsSigningKey(value)))
  }
  // Reads the indexed history tail. item_docs is sparse and cannot be used here.
  const previewQuery = `SELECT i.id,i.title,i.username,m.category,r.item AS restricted,
    1+COALESCE((SELECT v.version FROM item_versions v WHERE v.item=i.id
      ORDER BY v.version DESC LIMIT 1),0) AS version,
    d.has_signing_doc, CASE WHEN d.item IS NULL THEN i.envelope END AS missing
    FROM items i LEFT JOIN item_meta m ON m.item=i.id
    LEFT JOIN item_derived_state d ON d.item=i.id
    LEFT JOIN item_release_rules r ON r.item=i.id WHERE i.tenant=?`
  const fill = db.prepare(`INSERT OR IGNORE INTO item_derived_state
    SELECT id,? FROM items WHERE id=? AND tenant=? AND envelope=?`)
  function preview(tenant: string, i: Row, signing_document: boolean) {
    const release_rules = i.restricted == null ? null : releaseRuleView(tenant, i.id)
    return {
      id: String(i.id),
      title: String(i.title),
      username: String(i.username),
      version: Number(i.version),
      category:
        release_rules || signing_document
          ? 'release_signing_key'
          : i.category === 'release_signing_key'
            ? 'password'
            : String(i.category ?? 'password'),
      ...(signing_document ? { signing_document: true } : {}),
      release_rules,
    }
  }
  function describeItems(tenant: string, rows: Row[]) {
    const missing: { id: string; envelope: string; flag: number }[] = []
    const items = rows.map((i) => {
      if (i.has_signing_doc != null) return preview(tenant, i, i.has_signing_doc === 1)
      const id = String(i.id)
      const envelope = String(i.missing)
      const signing = holdsSigningKey(broker.open(envelope, id))
      missing.push({ id, envelope, flag: Number(signing) })
      return preview(tenant, i, signing)
    })
    // Decrypt outside the writer lock. The ciphertext predicate prevents stale
    // backfill if another broker changed an item in the meantime.
    if (missing.length)
      tx(() => {
        for (const m of missing) fill.run(m.flag, m.id, tenant, m.envelope)
      })
    return items
  }
  const queue = (tenant: string) => ({
    requests: db
      .prepare('SELECT * FROM secret_access WHERE tenant=? ORDER BY created DESC LIMIT 100')
      .all(tenant)
      .map(view),
    rules: db
      .prepare('SELECT * FROM secret_rules WHERE tenant=? ORDER BY created')
      .all(tenant)
      .map(ruleView),
  })
  // Keep the revision tenant-local. Triggers also cover older writers and roll back with their changes.
  db.exec(`CREATE TABLE IF NOT EXISTS vault_ui_seq(tenant TEXT PRIMARY KEY, seq INTEGER NOT NULL);
    DROP INDEX IF EXISTS picker_title;
    CREATE INDEX IF NOT EXISTS picker_releases ON item_release_rules(tenant,item);`)
  for (const table of [
    'items',
    'item_meta',
    'item_versions',
    'release_signers',
    'item_release_rules',
    'cli_hosts',
    'secret_access',
    'secret_rules',
    'secret_logins',
    'secret_rule_logins',
    'release_uses',
  ]) {
    for (const op of ['INSERT', 'DELETE', 'UPDATE']) {
      const refs = op === 'UPDATE' ? ['OLD', 'NEW'] : [op === 'INSERT' ? 'NEW' : 'OLD']
      const changes = refs.map((ref) => {
        const tenant = [
          'items',
          'item_release_rules',
          'cli_hosts',
          'secret_access',
          'secret_rules',
        ].includes(table)
          ? ref + '.tenant'
          : table === 'secret_rule_logins'
            ? '(SELECT tenant FROM secret_rules WHERE id=' + ref + '.rule)'
            : ['secret_logins', 'release_uses'].includes(table)
              ? '(SELECT tenant FROM secret_access WHERE id=' + ref + '.access)'
              : '(SELECT tenant FROM items WHERE id=' + ref + '.item)'
        return `INSERT INTO vault_ui_seq SELECT ${tenant},1 WHERE ${tenant} IS NOT NULL
          ON CONFLICT(tenant) DO UPDATE SET seq=seq+1;`
      })
      db.exec(`CREATE TRIGGER IF NOT EXISTS picker_${table}_${op} AFTER ${op} ON ${table}
        BEGIN ${changes.join(' ')} END`)
    }
  }
  // A blank category denotes an unresolved legacy envelope. Never treat it
  // as a password or let a cursor jump past a possible match.
  tx(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS picker_entries(
        id TEXT PRIMARY KEY,tenant TEXT NOT NULL,title TEXT COLLATE NOCASE NOT NULL,
        category TEXT NOT NULL,base TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS picker_by_category ON picker_entries(tenant,category,title,id);
      CREATE INDEX IF NOT EXISTS picker_by_base ON picker_entries(tenant,category,base,title,id);
      CREATE VIEW IF NOT EXISTS picker_projection AS
      SELECT i.id,i.tenant,i.title,
        CASE WHEN d.has_signing_doc=1 THEN 'release_signing_key'
          WHEN d.item IS NULL THEN '' ELSE base END category,base
      FROM (SELECT x.id,x.title,x.tenant,CASE WHEN r.item IS NOT NULL THEN 'release_signing_key'
        WHEN m.category='release_signing_key' THEN 'password' ELSE COALESCE(m.category,'password') END base
        FROM items x LEFT JOIN item_meta m ON m.item=x.id LEFT JOIN item_release_rules r ON r.item=x.id) i
      LEFT JOIN item_derived_state d ON d.item=i.id;`)
    db.exec(
      'CREATE TABLE IF NOT EXISTS picker_progress(tenant TEXT PRIMARY KEY,title TEXT,id TEXT,done INTEGER NOT NULL)',
    )
    for (const table of ['items', 'item_meta', 'item_derived_state', 'item_release_rules']) {
      const column = table === 'items' ? 'id' : 'item'
      for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
        const refs = op === 'UPDATE' ? ['OLD', 'NEW'] : [op === 'INSERT' ? 'NEW' : 'OLD']
        const ids = refs.map((ref) => ref + '.' + column).join(',')
        db.exec(`CREATE TRIGGER IF NOT EXISTS project_${table}_${op} AFTER ${op} ON ${table} BEGIN
          DELETE FROM picker_entries WHERE id IN (${ids});
          INSERT INTO picker_entries SELECT * FROM picker_projection WHERE id IN (${ids});
        END`)
      }
    }
  })
  // Triggers maintain rows moved behind a persisted keyset during the upgrade.
  function ready(tenant: string) {
    const read = db.prepare('SELECT * FROM picker_progress WHERE tenant=?')
    if (read.get(tenant)?.done) return true
    return tx(() => {
      const cursor = read.get(tenant)
      if (cursor?.done) return true
      const rows = db
        .prepare(
          `SELECT id,title FROM items WHERE tenant=?
        ${cursor ? 'AND (title COLLATE NOCASE,id)>(?,?)' : ''}
        ORDER BY title COLLATE NOCASE,id LIMIT 257`,
        )
        .all(tenant, ...(cursor ? [String(cursor.title), String(cursor.id)] : []))
      const insert = db.prepare(
        'INSERT OR IGNORE INTO picker_entries SELECT * FROM picker_projection WHERE id=?',
      )
      for (const row of rows.slice(0, 256)) insert.run(row.id)
      const last = rows[255]
      db.prepare('INSERT OR REPLACE INTO picker_progress VALUES(?,?,?,?)').run(
        tenant,
        last?.title ?? null,
        last?.id ?? null,
        Number(rows.length <= 256),
      )
      return rows.length <= 256
    })
  }
  const epoch = randomUUID()
  const revision = db.prepare('SELECT seq FROM vault_ui_seq WHERE tenant=?')
  // A wall-clock expiry changes the view even in the absence of any write.
  const queueTags = new Map<string, { seq: number; from: number; until: number; tag: string }>()
  const pageQuery = z
    .object({
      view: z.enum(['items', 'queue', 'detail']).optional(),
      after: z.string().max(120).optional(),
      category: z.enum(categories).optional(),
      prefix: z.string().max(200).optional(),
      item: z.string().min(1).max(100).optional(),
    })
    .strict()
  // A page starts after a title, so the cursor marks the title it was cut at: a rename in between is told, not skipped.
  const titleOf = db.prepare('SELECT title FROM items WHERE tenant=? AND id=?')
  const mark = (title: unknown) => digest(String(title)).slice(0, 16)
  const cursorAt = (tenant: string, id: unknown) =>
    String(id) + '~' + mark(titleOf.get(tenant, String(id))!.title)
  function listing(r: FastifyRequest, reply: FastifyReply) {
    const { tenant } = owner(r)
    const q = pageQuery.parse(r.query)
    reply.header('Cache-Control', 'private, no-store')
    if (q.view === 'queue') {
      const seq = Number(revision.get(tenant)?.seq ?? 0)
      const cached = queueTags.get(tenant)
      const from = Date.now()
      if (
        cached &&
        cached.seq === seq &&
        cached.from <= from &&
        from < cached.until &&
        cached.tag === r.headers['if-none-match']
      )
        return reply.header('ETag', cached.tag).code(304).send()
      // No secret document is needed to display existing release bindings.
      const items = db
        .prepare(
          `SELECT i.id,i.title FROM item_release_rules b JOIN items i ON i.id=b.item
        WHERE b.tenant=? AND i.tenant=? ORDER BY i.title,i.id`,
        )
        .all(tenant, tenant)
        .map((i) => ({ ...i, release_rules: releaseRuleView(tenant, i.id) }))
      const data = { ...queue(tenant), items }
      const tag = '"' + digest(JSON.stringify([epoch, tenant, seq, data])) + '"'
      let until = Infinity
      for (const row of data.requests) {
        if (row.state === 'waiting')
          until = Math.min(until, Date.parse(row.created_at) + secretAccessLimits.waitingMs)
        if (row.state === 'approved' && row.expires_at)
          until = Math.min(until, Date.parse(row.expires_at))
      }
      if (queueTags.size >= 256) queueTags.clear()
      queueTags.set(tenant, { seq, from, until, tag })
      reply.header('ETag', tag)
      return { ...data, tag }
    }
    if (q.view === 'detail') {
      if (!q.item) fail(400, 'Select an item')
      return {
        ...queue(tenant),
        items: describeItems(tenant, db.prepare(previewQuery + ' AND i.id=?').all(tenant, q.item!)),
      }
    }
    if (q.view === 'items' && q.category && !ready(tenant))
      return { indexing: true, items: [], next: null, categories }
    const prefix = q.prefix ?? ''
    if (q.view === 'items') {
      const seq = revision.get(tenant)?.seq ?? 0
      const tag =
        '"' + digest(JSON.stringify([epoch, tenant, seq, prefix, q.after, q.category])) + '"'
      reply.header('ETag', tag)
      if (r.headers['if-none-match'] === tag) return reply.code(304).send()
    }
    const params = [tenant]
    let sql = previewQuery
    if (prefix) {
      sql += " AND i.title LIKE ? ESCAPE '!'"
      params.push(prefix.replace(/[!%_]/g, '!$&') + '%')
    }
    if (q.after) {
      const cut = q.after.lastIndexOf('~'),
        id = q.after.slice(0, cut),
        last = cut < 0 ? undefined : titleOf.get(tenant, id)
      if (!last || mark(last.title) !== q.after.slice(cut + 1))
        throw new Refusal(409, 'The list changed. Return to the first page.', 'list_moved')
      sql += ' AND (i.title COLLATE NOCASE,i.id)>(?,?)'
      params.push(String(last!.title), id)
    }
    if (q.category && q.view === 'items') {
      const category = q.category
      const suffix = sql
        .slice(previewQuery.length)
        .replaceAll('i.title COLLATE NOCASE', 'p.title')
        .replaceAll('i.', 'p.')
      function seek(kind: string, limit: number, before?: Row) {
        const base = kind === '' && category !== 'release_signing_key'
        return db
          .prepare(
            `SELECT p.id,p.title FROM picker_entries p
          WHERE p.tenant=? AND p.category=? ${base ? 'AND p.base=?' : ''} ${suffix}
          ${before ? 'AND (p.title,p.id)<(?,?)' : ''}
          ORDER BY p.title,p.id LIMIT ?`,
          )
          .all(
            tenant,
            kind,
            ...(base ? [category] : []),
            ...params.slice(1),
            ...(before ? [String(before.title), String(before.id)] : []),
            limit,
          )
      }
      // Once 51 matches are known, later unresolved rows cannot affect this page.
      const known = seek(category, 51)
      const unknown = seek('', 65, known[50])
      const load = db.prepare(previewQuery + ' AND i.id=?')
      const fetchRows = (ids: Row[]) => ids.map(({ id }) => load.get(tenant, String(id))!)
      if (unknown.length) {
        describeItems(tenant, fetchRows(unknown.slice(0, 64)))
        if (unknown.length > 64) {
          reply.removeHeader('ETag')
          return { indexing: true, items: [], next: null, categories }
        }
      }
      const matches = unknown.length ? seek(category, 51) : known
      return {
        items: describeItems(tenant, fetchRows(matches.slice(0, 50))),
        next: matches.length > 50 ? cursorAt(tenant, matches[49].id) : null,
        categories,
        tag: reply.getHeader('etag'),
      }
    }
    const rows = db.prepare(sql + ' ORDER BY i.title COLLATE NOCASE,i.id LIMIT 51').all(...params)
    const page = {
      items: describeItems(tenant, rows.slice(0, 50)),
      next: rows.length > 50 ? cursorAt(tenant, rows[49].id) : null,
    }
    return q.view === 'items'
      ? { ...page, categories, tag: reply.getHeader('etag') }
      : { ...queue(tenant), ...page }
  }
  const expectedItem = {
    expected_version: z.number().int().positive().safe(),
    expected_category: z.string().min(1).max(64),
  }
  // A console page loaded before an upgrade does not say what it showed.
  function currentPage(body: unknown) {
    const sent = (body ?? {}) as Record<string, unknown>
    if (sent.expected_version === undefined || sent.expected_category === undefined)
      throw new Refusal(
        409,
        'This page is out of date. Reload it and choose the item again.',
        'page_out_of_date',
      )
  }
  function reviewedItem(tenant: string, id: string, expected: { expected_version: number; expected_category: string }) {
    const item = itemOf(tenant, id) ?? fail(404, 'Item unavailable')
    const row = db.prepare(previewQuery + ' AND i.id=?').get(tenant, id) ?? fail(404, 'Item unavailable')
    const seen = preview(tenant, row, holdsSigningKey(broker.open(String(item.envelope), id)))
    if (seen.version !== expected.expected_version || seen.category !== expected.expected_category)
      fail(409, 'This item changed since you selected it. Reload and choose the item again.')
    return item
  }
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
  function addRule(
    tenant: string,
    from: Row,
    name: string,
    item: string,
    maxHours: number,
    until: number | null,
    login: boolean,
  ) {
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
    if (login) db.prepare('INSERT INTO secret_rule_logins VALUES(?)').run(rule)
    event(tenant, login ? 'Standing login rule added' : 'Standing key rule added', rule)
    return rule
  }

  api.get('/admin/secret-access', async (r, reply) => listing(r, reply))
  api.post('/admin/secret-access/:id/approve', async (r) => {
    const s = owner(r)
    currentPage(r.body)
    const b = z
        .object({
          item_id: z.string().min(1).max(100),
          ...expectedItem,
          hours,
          // What the owner was shown: the agent may ask again with another purpose or length while the page is open.
          shown_purpose: z.string().max(200),
          always: z.boolean().optional(),
          // Set by a page that told the owner the username goes too.
          shown_login: z.boolean().optional(),
        })
        .strict()
        .parse(r.body)
    return tx(() => {
      const row = find(r, s.tenant)
      if (stateOf(row) !== 'waiting') fail(409, 'This request has ended or has already been decided')
      if (row.purpose !== b.shown_purpose)
        fail(409, 'This is not the request you were shown. Reload the page')
      if (!hostOf(s.tenant, row.host)) fail(409, 'The computer that asked has been removed')
      const item = reviewedItem(s.tenant, b.item_id, b)
      const rules = releaseRules(b.item_id)
      const login = isLogin(row.id)
      if (login && !b.shown_login)
        fail(409, 'This request also gets the item’s username. Reload the page to see it before approving')
      if (login && rules) fail(409, 'A release signing key is not sent as a login')
      if (login && !item.username) fail(409, 'This item has no username. Choose a login item')
      if (rules && b.always) fail(409, 'This key asks every time: it cannot be always allowed')
      if (rules && !boundTo(rules, row)) fail(409, 'This key is bound to another computer or agent key')
      const now = Date.now()
      // A record of who approved: the owner's sign-in name where there is one.
      const name = db.prepare("SELECT username FROM profile_password WHERE id='owner'").get()?.username
      db.prepare('INSERT OR REPLACE INTO secret_approvers VALUES(?,?)').run(String(row.id), String(name ?? 'owner'))
      const rule = b.always ? addRule(s.tenant, row, String(row.name), b.item_id, b.hours, null, login) : null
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
    const s = owner(r)
    currentPage(r.body)
    const b = z
        .object({
          access_id: z.string().uuid(),
          name: keyName,
          ...expectedItem,
          item_id: z.string().min(1).max(100),
          hours,
          days: z.number().int().min(1).max(3650).optional(),
          // Refuse instead of replacing: for a grant made without reviewing what rules already exist.
          only_new: z.boolean().optional(),
          login: z.boolean().optional(),
        })
        .strict()
        .parse(r.body)
    return tx(() => {
      const from =
        db
          .prepare("SELECT * FROM secret_access WHERE id=? AND tenant=? AND state IN ('approved','revoked')")
          .get(b.access_id, s.tenant) ?? fail(404, 'Choose an agent you have approved before')
      if (!hostOf(s.tenant, from.host)) fail(409, 'That computer has been removed')
      const item = reviewedItem(s.tenant, b.item_id, b)
      if (b.login && !item.username) fail(409, 'This item has no username')
      if (releaseRules(b.item_id)) fail(409, 'This key asks every time: it cannot have a standing rule')
      // A rule is one per computer, agent key and name, across all items. Writing over it would move the name to this item
      // and leave what the old rule approved outside its Remove.
      if (
        b.only_new &&
        db
          .prepare('SELECT 1 FROM secret_rules WHERE host=? AND key=? AND agent=? AND name=?')
          .get(String(from.host), String(from.key), String(from.agent), b.name)
      )
        fail(409, 'This agent already has a standing rule for that name. Review it in Approvals, or use Give access.')
      const rule = addRule(
        s.tenant,
        from,
        b.name,
        b.item_id,
        b.hours,
        b.days ? Date.now() + b.days * 86400000 : null,
        !!b.login,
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
    const s = owner(r)
    currentPage(r.body)
    const item = z.object({ id: z.string().min(1).max(100) }).parse(r.params).id,
      { access_id, signer, ...expected } = z
        .object({ ...expectedItem, access_id: z.string().uuid(), signer: z.boolean().default(false) })
        .strict()
        .parse(r.body)
    return tx(() => {
      const held = reviewedItem(s.tenant, item, expected)
      if (signer) {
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
    endGrants,
    indexValue,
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
