import { createHash } from 'node:crypto'
import { z } from 'zod'

export const telegramRead = 'telegram.updates.read'
export const twilioReads = [
  'twilio.inbound_list',
  'twilio.inbound_get',
  'twilio.outbound_list',
  'twilio.outbound_get',
] as const
const telegramWindow = 100
const resultBudget = 60 * 1024
const providerBudget = 256 * 1024
const twilioPages = 5
const twilioPageSize = 100
const twilioWindow = twilioPages * twilioPageSize
// An incomplete inbound page may also carry the SIDs seen in its last second.
const inboundBudget = resultBudget - (twilioWindow * 37 + 128)

export class ConnectorReadError extends Error {}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const integer = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null)
const truncate = (value: unknown, limit: number) =>
  typeof value === 'string' ? Array.from(value).slice(0, limit).join('') : ''
const cursorId = z.number().int().nonnegative()
const telegramInput = z.strictObject({
  limit: z.number().int().min(1).max(50).default(50),
  after: z.strictObject({ update_id: cursorId }).nullish(),
})
const sid = z.string().regex(/^SM[0-9a-f]{32}$/)
const number = z.string().regex(/^whatsapp:\+[1-9][0-9]{6,14}$/)
const instant = z.iso
  .datetime({ precision: 0 })
  .refine((value) => new Date(value).toISOString().replace('.000', '') === value)
const inboundInput = z.strictObject({
  after: z
    .strictObject({ date_sent: instant, sid, seen_sids: z.array(sid).max(twilioWindow).optional() })
    .nullish(),
  limit: z.number().int().min(1).max(50).default(50),
  sender: number.nullish(),
})
const outboundInput = z.strictObject({
  to: number,
  since: instant,
  limit: z.number().int().min(1).max(20).default(20),
})
const fetchInput = z.strictObject({ message_sid: sid })

// The inline budget counts the ASCII-escaped form used by existing callers.
function bytes(value: unknown) {
  return JSON.stringify(value).replace(/[^\x00-\x7e]/g, '\\u0000').length
}
function prefix<T>(rows: T[], limit: number, budget = resultBudget) {
  const selected: T[] = []
  let size = 2
  for (const row of rows.slice(0, limit)) {
    size += bytes(row) + (selected.length ? 1 : 0)
    if (size > budget) break
    selected.push(row)
  }
  return selected
}
async function providerJson(
  send: typeof fetch,
  url: URL,
  init: RequestInit,
  unavailable: string,
  refusal: (status: number) => string,
  missing = false,
  oversized = unavailable,
) {
  const response = await send(url, init)
  if (!response.ok) {
    await response.body?.cancel()
    if (missing && response.status === 404) return null
    throw new ConnectorReadError(refusal(response.status))
  }
  if (!response.body) throw new ConnectorReadError(unavailable)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > providerBudget) {
        await reader.cancel()
        throw new ConnectorReadError(oversized)
      }
      chunks.push(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
  try {
    return record(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))),
    )
  } catch {
    throw new ConnectorReadError(unavailable)
  }
}
const telegramRefusal = (status: number) =>
  status === 401 || status === 404
    ? 'telegram_credential_refused'
    : status === 409
      ? 'telegram_conflict'
      : status >= 400 && status < 500 && ![408, 499].includes(status)
        ? 'telegram_request_refused'
        : 'telegram_unavailable'
const twilioRefusal = (status: number) =>
  status === 401 || status === 403
    ? 'twilio_credential_refused'
    : status >= 400 && status < 500 && ![408, 499].includes(status)
      ? 'twilio_request_refused'
      : 'twilio_unavailable'

function shapeUpdate(value: unknown, allowed: Set<number>) {
  const row = record(value),
    update_id = integer(row.update_id)
  if (update_id === null || update_id < 0) return
  const message = record(row.message),
    callback = record(row.callback_query)
  const isMessage = row.callback_query == null && Object.keys(message).length > 0
  if (!isMessage && (row.message != null || !Object.keys(callback).length)) return
  const original = isMessage ? message : record(callback.message),
    chat = record(original.chat),
    chat_id = integer(chat.id)
  if (chat_id === null || !allowed.has(chat_id)) return
  const sender = record((isMessage ? message : callback).from)
  const base = {
    update_id,
    kind: isMessage ? 'message' : 'callback_query',
    chat_id,
    chat_type:
      typeof chat.type === 'string' &&
      ['private', 'group', 'supergroup', 'channel'].includes(chat.type)
        ? chat.type
        : null,
    from_user_id: integer(sender.id),
    text: truncate(isMessage ? message.text : callback.data, 4096),
    message_id: integer(original.message_id),
  }
  return isMessage
    ? { ...base, date: integer(message.date) }
    : {
        ...base,
        callback_query_id:
          typeof callback.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(callback.id)
            ? callback.id
            : null,
      }
}

export function telegramReadPlan(
  args: Record<string, unknown>,
  resources: string[],
  secret: string,
) {
  const q = telegramInput.safeParse(args)
  if (!q.success) throw new ConnectorReadError('telegram_request_invalid')
  const allowed = new Set(
    resources.filter((v) => /^-?\d{1,16}$/.test(v) && Math.abs(Number(v)) <= 1e15).map(Number),
  )
  if (!allowed.size) throw new ConnectorReadError('telegram_chat_not_allowed')
  if (!/^[0-9]{6,12}:[A-Za-z0-9_-]{35}$/.test(secret))
    throw new ConnectorReadError('telegram_credential_unavailable')
  const url = new URL('https://api.telegram.org/bot' + secret + '/getUpdates')
  const init = {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ limit: telegramWindow, timeout: 0 }),
    redirect: 'error' as const,
    signal: AbortSignal.timeout(10000),
  }
  return {
    url,
    init,
    async read(send: typeof fetch, authorize: () => void) {
      authorize()
      const document = await providerJson(
        send,
        url,
        init,
        'telegram_unavailable',
        telegramRefusal,
        false,
        'updates_window_truncated',
      )
      if (!document || document.ok !== true || !Array.isArray(document.result))
        throw new ConnectorReadError('telegram_unavailable')
      const rows = document.result
      if (rows.length >= telegramWindow) throw new ConnectorReadError('updates_window_truncated')
      const floor = q.data.after?.update_id ?? -1
      const rawIds = rows.map((value) => integer(record(value).update_id))
      if (floor >= 0 && !rawIds.includes(floor) && rawIds.some((id) => id !== null && id <= floor))
        throw new ConnectorReadError('updates_cursor_reset')
      const kept = new Map<number, NonNullable<ReturnType<typeof shapeUpdate>>>()
      for (const value of rows) {
        const item = shapeUpdate(value, allowed)
        if (item && item.update_id > floor && !kept.has(item.update_id))
          kept.set(item.update_id, item)
      }
      const ordered = [...kept.values()].sort((a, b) => a.update_id - b.update_id)
      const updates = prefix(ordered, q.data.limit)
      const cursor = updates.at(-1)?.update_id ?? q.data.after?.update_id
      return {
        updates,
        next_after: cursor === undefined ? null : { update_id: cursor },
        complete: ordered.length === updates.length,
      }
    },
  }
}

function dateOf(row: Record<string, unknown>) {
  for (const value of [row.date_sent, row.date_created]) {
    if (
      typeof value !== 'string' ||
      !/^(?:[A-Z][a-z]{2}, \d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} [+-]\d{4}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/.test(
        value,
      )
    )
      continue
    const milliseconds = Date.parse(value)
    if (Number.isFinite(milliseconds))
      return new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, 'Z')
  }
  return null
}

function inboundMessage(row: Record<string, unknown>, sender: string, after: string | null) {
  const date_sent = dateOf(row)
  const message_sid = sid.safeParse(row.sid),
    from = number.safeParse(row.from)
  if (
    row.direction !== 'inbound' ||
    row.to !== sender ||
    !message_sid.success ||
    !from.success ||
    !date_sent ||
    (after && date_sent < after)
  )
    return
  const media = String(row.num_media ?? '')
  return {
    message_sid: message_sid.data,
    from: from.data,
    to: sender,
    date_sent,
    num_media: /^\d+$/.test(media) && Number.isSafeInteger(Number(media)) ? Number(media) : 0,
    body: truncate(row.body, 1600),
  }
}

function byTimeAndSid(
  a: { date_sent: string; message_sid: string },
  b: { date_sent: string; message_sid: string },
) {
  return a.date_sent.localeCompare(b.date_sent) || a.message_sid.localeCompare(b.message_sid)
}

function outboundMessage(row: Record<string, unknown>, sender: string) {
  const date_sent = dateOf(row)
  const message_sid = sid.safeParse(row.sid),
    to = number.safeParse(row.to)
  if (
    typeof row.direction !== 'string' ||
    !row.direction.startsWith('outbound') ||
    row.from !== sender ||
    !message_sid.success ||
    !to.success ||
    !date_sent ||
    typeof row.status !== 'string' ||
    !/^[a-z_]{1,20}$/.test(row.status)
  )
    return
  const body_sha256 = createHash('sha256')
    .update(typeof row.body === 'string' ? row.body : '')
    .digest('hex')
  return { message_sid: message_sid.data, to: to.data, date_sent, status: row.status, body_sha256 }
}

export function twilioReadPlan(
  operation: string,
  args: Record<string, unknown>,
  resources: string[],
  secret: string,
  now: number,
) {
  const incoming = operation.startsWith('twilio.inbound_')
  const input = operation.endsWith('_get') ? fetchInput : incoming ? inboundInput : outboundInput
  const parsed = input.safeParse(args)
  if (!parsed.success) throw new ConnectorReadError('twilio_unavailable')
  const senders = resources.filter((v) => number.safeParse(v).success)
  if (senders.length !== 1) throw new ConnectorReadError('twilio_resource_unavailable')
  const sender = senders[0]
  const [account, user, password, ...extra] = secret.split(':')
  if (
    !/^AC[0-9a-f]{32}$/i.test(account) ||
    !user ||
    extra.length ||
    (password !== undefined && (!/^SK[0-9a-f]{32}$/i.test(user) || !password))
  )
    throw new ConnectorReadError('twilio_credential_unavailable')
  const path = '/2010-04-01/Accounts/' + account + '/Messages'
  const origin = 'https://api.twilio.com'
  const init = {
    method: 'GET',
    body: undefined,
    headers: {
      Accept: 'application/json',
      Authorization:
        'Basic ' +
        Buffer.from(password === undefined ? account + ':' + user : user + ':' + password).toString(
          'base64',
        ),
    },
    redirect: 'error' as const,
    signal: AbortSignal.timeout(15000),
  }
  const argsRead = parsed.data
  const request = (send: typeof fetch, url: URL, missing = false) =>
    providerJson(send, url, init, 'twilio_unavailable', twilioRefusal, missing)
  if ('message_sid' in argsRead) {
    const url = new URL(origin + path + '/' + argsRead.message_sid + '.json')
    return {
      url,
      init,
      async read(send: typeof fetch, authorize: () => void) {
        authorize()
        const row = await request(send, url, true)
        if (row?.sid !== argsRead.message_sid) return { exists: false }
        if (!incoming) {
          const result = outboundMessage(row, sender)
          return result ? { exists: true, ...result } : { exists: false }
        }
        const result = inboundMessage(row, sender, null)
        return result
          ? {
              exists: true,
              direction: 'inbound',
              to_is_grant_number: true,
              from: result.from,
              date_sent: result.date_sent,
              body: result.body,
            }
          : { exists: false }
      },
    }
  }
  const floor = new Date(now - 15 * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const after = 'after' in argsRead ? argsRead.after : null
  if (after && after.date_sent < floor)
    throw new ConnectorReadError('inbound_cursor_expired')
  const since = 'since' in argsRead ? argsRead.since : after?.date_sent ?? floor
  const root = path + '.json'
  const url = new URL(origin + root)
  url.searchParams.set('PageSize', String(twilioPageSize))
  url.searchParams.set('To', 'to' in argsRead ? argsRead.to : sender)
  url.searchParams.set('DateSent>', since.slice(0, 10))
  const counterparty = 'sender' in argsRead ? argsRead.sender : null
  if (counterparty) url.searchParams.set('From', counterparty)
  return {
    url,
    init,
    async read(send: typeof fetch, authorize: () => void) {
      let next = url,
        covered = false
      const all: Record<string, unknown>[] = []
      for (let page = 0; page < twilioPages; page++) {
        authorize()
        const data = await request(send, next)
        if (!data || !Array.isArray(data.messages) || data.messages.length > twilioPageSize)
          throw new ConnectorReadError('twilio_unavailable')
        const rows = data.messages.map(record)
        all.push(...rows)
        const token = data.next_page_uri
        if (token === null) {
          covered = true
          break
        }
        if (typeof token !== 'string' || token.length > 4096 || !token.startsWith(root + '?'))
          throw new ConnectorReadError('twilio_unavailable')
        next = new URL(origin + token)
        if (next.pathname !== root || !next.search || next.hash)
          throw new ConnectorReadError('twilio_unavailable')
        if (
          rows.some((row) => {
            const date = dateOf(row)
            return date !== null && date < since
          })
        ) {
          covered = true
          break
        }
      }
      if (incoming && !covered) throw new ConnectorReadError('inbound_window_truncated')
      if (incoming) {
        const kept = new Map<string, NonNullable<ReturnType<typeof inboundMessage>>>()
        for (const row of all) {
          const item = inboundMessage(row, sender, since)
          if (item && (!counterparty || item.from === counterparty) && !kept.has(item.message_sid))
            kept.set(item.message_sid, item)
        }
        const seen = new Set(after?.seen_sids)
        const unreported = [...kept.values()]
          .filter((item) => item.date_sent !== after?.date_sent || !seen.has(item.message_sid))
          .sort(byTimeAndSid)
        const messages = prefix(unreported, argsRead.limit, inboundBudget)
        const last = messages.at(-1)
        const complete = messages.length === unreported.length
        const cursor = last
          ? { date_sent: last.date_sent, sid: last.message_sid }
          : after
            ? { date_sent: after.date_sent, sid: after.sid }
            : null
        if (last && cursor && !complete) {
          const emitted = new Set(messages.map((item) => item.message_sid))
          const seen_sids = [...kept.values()]
            .filter(
              (item) =>
                item.date_sent === last.date_sent &&
                (emitted.has(item.message_sid) ||
                  (item.date_sent === after?.date_sent && seen.has(item.message_sid))),
            )
            .map((item) => item.message_sid)
            .sort()
          return { messages, complete, next_after: { ...cursor, seen_sids } }
        }
        return { messages, complete, next_after: cursor }
      }
      if (!('to' in argsRead)) throw new ConnectorReadError('twilio_unavailable')
      const recipient = argsRead.to
      const ordered = all
        .flatMap((row) => {
          const item = outboundMessage(row, sender)
          return item && item.to === recipient && item.date_sent >= since ? [item] : []
        })
        .sort(byTimeAndSid)
      const messages = prefix(ordered, argsRead.limit)
      return { messages, complete: covered && messages.length === ordered.length }
    },
  }
}
