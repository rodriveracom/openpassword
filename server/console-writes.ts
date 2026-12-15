// A console write that is sent again with the same Idempotency-Key is answered from the first attempt and has no
// second effect, so a caller can safely retry across an upgrade. The key is claimed after any passkey approval and
// before the route runs. Once claimed it is never run again: refusals are saved like successes, because a route can
// spend something (a one-time intake ticket) before it refuses, and after a crash or server error nobody knows.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { digest } from './store.ts'

const keyShape = /^[A-Za-z0-9_-]{16,100}$/
// The saved answer can hold a one-time token, so it is kept briefly; the claim itself is kept much longer.
const answerFor = 5 * 60_000
const claimFor = 24 * 3600_000
const sweepEvery = 60_000
// Sign-in and sign-out manage the session the key is scoped to. A saved answer must not stand in for a later workspace
// switch; the console sends a switch once, because a late repeat could undo a newer one. A revealed value is never
// stored a second time.
const excluded: ReadonlySet<string> = new Set([
  '/admin/login',
  '/admin/logout',
  '/admin/switch',
  '/admin/items/:id/reveal',
  '/admin/upgrade/challenge',
  '/admin/upgrade',
])

// Closed set. Callers and contract cases compare the code, never the text.
const refusals = {
  write_key_invalid: [400, 'Idempotency-Key must be 16 to 100 letters, digits, "-" or "_"'],
  write_key_reused: [409, 'This Idempotency-Key was used for a different request'],
  write_in_progress: [409, 'This change is still being applied. Try again shortly'],
  write_outcome_unknown: [409, 'This change may or may not have been applied. Check before making it again'],
  write_answer_expired: [
    409,
    'This change was already attempted and its answer is no longer kept. Check before making it again',
  ],
} as const

export function consoleWrites(
  api: FastifyInstance,
  db: DatabaseSync,
  session: (r: FastifyRequest) => { token: string; tenant: string },
  seal: (value: unknown, context: string) => string,
  open: (value: string, context: string) => any,
  now: () => number,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS console_writes(session TEXT NOT NULL,key TEXT NOT NULL,at INTEGER NOT NULL,request TEXT NOT NULL,response TEXT,PRIMARY KEY(session,key));
    CREATE INDEX IF NOT EXISTS console_writes_age ON console_writes(at)`)
  // Claims this process is still working on. A claim that is not here and has no answer was interrupted.
  const live = new Set<string>()
  const claims = new WeakMap<FastifyRequest, { session: string; tenant: string; key: string }>()
  const context = (s: string, key: string) => 'console-write/' + s + '/' + key
  function sweep() {
    db.prepare("UPDATE console_writes SET response='' WHERE at<=? AND response<>''").run(now() - answerFor)
    db.prepare('DELETE FROM console_writes WHERE at<=?').run(now() - claimFor)
  }
  // Also on a timer and at start: a saved answer must not outlive its time just because no other change is made.
  sweep()
  const timer = setInterval(() => {
    try {
      sweep()
    } catch (e) {
      console.warn('Expired console answers were not cleared: ' + (e as Error).message)
    }
  }, sweepEvery)
  timer.unref()
  api.addHook('preClose', async () => clearInterval(timer))
  const refuse = (reply: FastifyReply, code: keyof typeof refusals) =>
    reply.code(refusals[code][0]).send({ code, detail: refusals[code][1], public: true })

  function target(r: FastifyRequest) {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method)) return null
    const path = r.routeOptions.url ?? ''
    if (!(path.startsWith('/admin/') || path.startsWith('/profile/')) || excluded.has(path)) return null
    const key = r.headers['idempotency-key']
    return key === undefined ? null : { key }
  }
  // The workspace is part of what was asked: the same words in another workspace are a different change.
  const fingerprint = (r: FastifyRequest, tenant: string) =>
    digest(JSON.stringify([tenant, r.method, r.url, r.body ?? null]))

  // Answers a request whose key is already claimed. Returns nothing when the key is free.
  function answer(r: FastifyRequest, reply: FastifyReply, s: string, tenant: string, key: string) {
    const row = db.prepare('SELECT at,request,response FROM console_writes WHERE session=? AND key=?').get(s, key)
    if (!row) return
    if (open(String(row.request), context(s, key) + '/request') !== fingerprint(r, tenant))
      return refuse(reply, 'write_key_reused')
    if (row.response === null)
      return refuse(reply, live.has(context(s, key)) ? 'write_in_progress' : 'write_outcome_unknown')
    if (!row.response || Number(row.at) <= now() - answerFor) return refuse(reply, 'write_answer_expired')
    const saved = open(String(row.response), context(s, key) + '/' + tenant) as {
      status: number
      type: string
      body: string
    }
    return reply.code(saved.status).header('OpenPassword-Replayed', 'true').type(saved.type).send(saved.body)
  }

  api.addHook('onSend', async (r, reply, payload) => {
    const claim = claims.get(r)
    if (!claim) return payload
    claims.delete(r)
    const { session: s, tenant, key } = claim
    live.delete(context(s, key))
    const status = reply.statusCode
    // After a server error nobody knows what happened: the claim stays without an answer.
    if (status < 500 && (typeof payload === 'string' || payload == null)) {
      const type = String(reply.getHeader('content-type') ?? 'application/json; charset=utf-8')
      db.prepare('UPDATE console_writes SET at=?,response=? WHERE session=? AND key=?').run(
        now(),
        seal({ status, type, body: payload ?? '' }, context(s, key) + '/' + tenant),
        s,
        key,
      )
    }
    return payload
  })

  return {
    // Before passkey approval: a repeat of a finished change must not ask for, or spend, a second approval.
    replay: async (r: FastifyRequest, reply: FastifyReply) => {
      const t = target(r)
      if (!t) return
      if (typeof t.key !== 'string' || !keyShape.test(t.key)) return refuse(reply, 'write_key_invalid')
      sweep()
      const s = session(r)
      return answer(r, reply, s.token, s.tenant, t.key)
    },
    // After passkey approval: take the key, or answer from whoever took it while the approval was being checked.
    claim: async (r: FastifyRequest, reply: FastifyReply) => {
      const t = target(r)
      if (!t) return
      const key = String(t.key),
        { token: s, tenant } = session(r)
      const taken = db
        .prepare('INSERT OR IGNORE INTO console_writes VALUES(?,?,?,?,NULL)')
        .run(s, key, now(), seal(fingerprint(r, tenant), context(s, key) + '/request'))
      if (!taken.changes) return answer(r, reply, s, tenant, key)
      live.add(context(s, key))
      claims.set(r, { session: s, tenant, key })
    },
  }
}
