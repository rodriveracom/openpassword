// zeo.activity/v1: what waits for the owner, as one read-only list for a notification client. It names the agent and
// the service and nothing else: no arguments, previews, item names or amounts.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

export type Waiting = {
  kind: 'approval' | 'budget'
  // What names this request for as long as it waits.
  key: (string | number)[]
  title: string
  at: number
}
type Deps = {
  // The owner's console session, for a reader with no token.
  owner: (r: FastifyRequest) => string
  event: (tenant: string, action: string, subject: string) => void
  tx: <T>(f: () => T) => T
  // Everything that waits for the workspace's owner, as Approvals lists it.
  waiting: (tenant: string) => { list: Waiting[]; truncated: boolean }
  // How often an open stream looks for changes, and how long it stays silent before a heartbeat.
  tickMs?: number
  beatMs?: number
}
type Item = {
  id: string
  kind: Waiting['kind']
  severity: 'action_required'
  state: 'open' | 'resolved'
  occurred_at: string
  title: string
  item_ref: string
}
// What has been stated for one workspace. seq rises by one for each change; the log holds the changes after floor.
type State = { open: Item[]; cut: boolean; seq: number; floor: number; log: { seq: number; item: Item }[] }
type Reader = { tenant: string; request: FastifyRequest; reply: FastifyReply; out: PassThrough; sent: number; spoke: number }

const MOST = 500
const KEPT = 1000
const STREAMS = 64
const STREAMS_EACH = 8
// A reader this far behind in taking its bytes is cut off; it connects again and is given a snapshot.
const UNREAD = 1 << 20
// How long an ending stream is given to deliver its last bytes.
const LINGER = 500
const hash = (value: string) => createHash('sha256').update(value).digest('base64url')
// At most 200 bytes of plain text.
function short(text: string) {
  let out = text.replace(/\p{Cc}+/gu, ' ')
  while (Buffer.byteLength(out) > 200) out = out.slice(0, -1)
  return out.toWellFormed()
}

export function activityFeed(api: FastifyInstance, db: DatabaseSync, deps: Deps): { end(): void; created(tenant: string): number | null } {
  db.exec(`CREATE TABLE IF NOT EXISTS activity_source(id INTEGER PRIMARY KEY CHECK(id=1),source TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS activity_tokens(tenant TEXT PRIMARY KEY,digest TEXT NOT NULL UNIQUE,created INTEGER NOT NULL)`)
  db.prepare('INSERT OR IGNORE INTO activity_source VALUES(1,?)').run(randomUUID())
  const source = String(db.prepare('SELECT source FROM activity_source').get()!.source)
  // New with every start, so a reader never holds a restored vault to a position it reached before the restore.
  const epoch = randomUUID()
  const states = new Map<string, State>()

  function reader(r: FastifyRequest) {
    const bearer = r.headers.authorization
    if (bearer === undefined) return deps.owner(r)
    const token = /^Bearer (opaf_[A-Za-z0-9_-]{43})$/.exec(bearer)?.[1]
    const row = token ? db.prepare('SELECT tenant FROM activity_tokens WHERE digest=?').get(hash(token)) : undefined
    if (!row) throw Object.assign(Error('This activity token is not valid'), { statusCode: 401 })
    return String(row.tenant)
  }

  // Looks at what waits now and records what changed since it last looked.
  function refresh(tenant: string): State {
    const { list, truncated } = deps.waiting(tenant)
    const all = list
      .map((w): Item => {
        const id = hash(JSON.stringify([w.kind, ...w.key])).slice(0, 32)
        return { id, kind: w.kind, severity: 'action_required', state: 'open', occurred_at: new Date(w.at).toISOString(), title: short(w.title), item_ref: id }
      })
      .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.id.localeCompare(b.id))
    const open = all.slice(0, MOST),
      cut = truncated || all.length > MOST
    let state = states.get(tenant)
    if (!state) states.set(tenant, (state = { open, cut, seq: 1, floor: 1, log: [] }))
    if (JSON.stringify([state.cut, state.open]) === JSON.stringify([cut, open])) return state
    if (cut || state.cut) {
      // An item missing from a cut list may still be waiting, so no change can be told one by one: start over.
      state.floor = ++state.seq
      state.log = []
    } else {
      const before = new Map(state.open.map((i) => [i.id, JSON.stringify(i)])),
        now = new Set(open.map((i) => i.id))
      const changed = [
        ...state.open.filter((i) => !now.has(i.id)).map((i): Item => ({ ...i, state: 'resolved' })),
        ...open.filter((i) => before.get(i.id) !== JSON.stringify(i)),
      ]
      for (const item of changed) state.log.push({ seq: ++state.seq, item })
      while (state.log.length > KEPT) state.floor = state.log.shift()!.seq
    }
    state.open = open
    state.cut = cut
    return state
  }

  api.get('/activity', async (r) => {
    const tenant = reader(r)
    const state = refresh(tenant)
    return { schema: 'zeo.activity/v1', source, account: tenant, epoch, watermark: state.seq, truncated: state.cut, open: state.open }
  })

  // The same list, then each change to it, as server-sent events.
  // streams are those still being told; open holds each until its response has closed, which is what the limits count.
  const streams = new Set<Reader>(),
    open = new Set<Reader>()
  let timer: NodeJS.Timeout | undefined
  let ended = false
  function forget(to: Reader) {
    streams.delete(to)
    if (!streams.size) {
      clearInterval(timer)
      timer = undefined
    }
  }
  // Nothing more is delivered, not even what is queued.
  function cut(to: Reader) {
    forget(to)
    to.out.destroy()
    to.reply.raw.destroy()
  }
  function finish(to: Reader) {
    forget(to)
    to.out.end()
    setTimeout(() => open.has(to) && cut(to), LINGER).unref()
  }
  function write(to: Reader, chunk: string) {
    if (to.out.destroyed || to.out.writableEnded) return
    if (to.out.writableLength + to.out.readableLength + to.reply.raw.writableLength + Buffer.byteLength(chunk) > UNREAD) return cut(to)
    to.out.write(chunk)
    to.spoke = Date.now()
  }
  // The id names the epoch: seq starts again with each, and a position from another one must not be resumed.
  function say(to: Reader, event: string, data: unknown, seq?: number) {
    write(to, (seq === undefined ? '' : 'id: ' + epoch + ':' + seq + '\n') + 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
  }
  function snapshot(to: Reader, state: State) {
    say(to, 'snapshot', { watermark: state.seq, truncated: state.cut, open: state.open }, state.seq)
    to.sent = state.seq
  }
  function tick() {
    const seen = new Map<string, State>()
    for (const to of [...streams]) {
      try {
        // A revoked token and an ended session get nothing more.
        if (reader(to.request) !== to.tenant) {
          cut(to)
          continue
        }
        const state = seen.get(to.tenant) ?? refresh(to.tenant)
        seen.set(to.tenant, state)
        if (to.sent < state.floor) {
          say(to, 'reset', {})
          snapshot(to, state)
        } else
          for (const change of state.log)
            if (change.seq > to.sent) {
              say(to, 'item', change, change.seq)
              to.sent = change.seq
            }
        if (Date.now() - to.spoke >= (deps.beatMs ?? 15000)) {
          write(to, ':\n\n')
        }
      } catch {
        cut(to)
      }
    }
  }

  api.get('/activity/stream', async (request, reply) => {
    const tenant = reader(request)
    if (ended) throw Object.assign(Error('The broker is updating'), { statusCode: 503 })
    if (open.size >= STREAMS || [...open].filter((s) => s.tenant === tenant).length >= STREAMS_EACH)
      throw Object.assign(Error('Too many open activity streams'), { statusCode: 429 })
    const state = refresh(tenant)
    const to: Reader = { tenant, request, reply, out: new PassThrough(), sent: 0, spoke: Date.now() }
    say(to, 'hello', { schema: 'zeo.activity/v1', source, account: tenant, epoch })
    // The changes a returning reader missed, for its history; the snapshot after them is what is open now.
    const last = request.headers['last-event-id']
    if (last !== undefined) {
      const [, from, at] = /^([0-9a-f-]{36}):(\d{1,15})$/.exec(String(last)) ?? []
      const seen = from === epoch ? Number(at) : -1
      if (seen < state.floor || seen > state.seq) say(to, 'reset', {})
      else for (const change of state.log) if (change.seq > seen) say(to, 'item', change, change.seq)
    }
    open.add(to)
    streams.add(to)
    reply.raw.once('close', () => {
      open.delete(to)
      forget(to)
    })
    snapshot(to, state)
    if (!timer) {
      timer = setInterval(tick, deps.tickMs ?? 2000)
      timer.unref()
    }
    return reply.type('text/event-stream').header('Cache-Control', 'no-store, no-transform').header('X-Accel-Buffering', 'no').send(to.out)
  })

  // One token for each workspace. It reads this list and nothing else; a new one replaces the old.
  api.post('/admin/activity-token', async (r) => {
    const tenant = deps.owner(r),
      token = 'opaf_' + randomBytes(32).toString('base64url')
    deps.tx(() => {
      db.prepare('INSERT OR REPLACE INTO activity_tokens VALUES(?,?,?)').run(tenant, hash(token), Date.now())
      deps.event(tenant, 'Activity feed token created', tenant)
    })
    return { token }
  })
  api.delete('/admin/activity-token', async (r) => {
    const tenant = deps.owner(r)
    deps.tx(() => {
      if (db.prepare('DELETE FROM activity_tokens WHERE tenant=?').run(tenant).changes) deps.event(tenant, 'Activity feed token revoked', tenant)
    })
    return { ok: true }
  })

  return {
    // Ends every stream and takes no more: an open one would hold up a shutdown or a handover.
    end() {
      ended = true
      for (const to of [...streams]) finish(to)
    },
    created: (tenant: string) => (db.prepare('SELECT created FROM activity_tokens WHERE tenant=?').get(tenant)?.created as number | undefined) ?? null,
  }
}
