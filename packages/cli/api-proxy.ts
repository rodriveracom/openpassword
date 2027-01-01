// A loopback door to one connected HTTP API, for a program that only knows how to change its base address. Each request
// becomes the brokered call `openpassword api` makes: the broker holds the API's key, applies its rules and asks the
// owner when a rule says to. The listener and its checks are the model proxy's.
import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { bodyText } from './api.js'
import { listenLocal, receive, refuse, type Listening } from './proxy.js'

const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']
// The most the broker takes as a call's body.
const largest = 262144
type Send = (path: string, body?: unknown) => Promise<any>
type Keys = { keep: (ms: number) => void; forget: () => void }
type Options = { trace?: (event: 'busy' | 'closed' | 'finished' | 'released') => void; wait?: () => Promise<unknown>; patience?: number; now?: () => number }

export function serveApiProxy(
  listening: Listening,
  key: string,
  publish: (bound: number) => () => void,
  api: string,
  send: Send,
  { trace, wait = () => new Promise((done) => setTimeout(done, 3000)), patience = 90000, now = Date.now }: Options = {},
) {
  // The request key of each call whose answer has not reached its caller, by what was asked. It is taken before the
  // broker is first asked, so a program that gives up and tries again asks about that call: it is neither put to the
  // owner twice nor sent twice.
  const kept = new Map<string, { key: string; until: number }>(),
    busy = new Set<string>()
  async function forward(request: IncomingMessage, response: ServerResponse) {
    const method = String(request.method),
      target = String(request.url),
      mark = target.indexOf('?')
    if (!methods.includes(method) || !target.startsWith('/')) return refuse(response, 405, 'This proxy cannot send that request')
    const bytes = await receive(request, largest)
    if (!bytes) return refuse(response, 413, 'The request body is larger than 256 KiB')
    let body: string | undefined
    try {
      body = bodyText(bytes)
    } catch (error) {
      return refuse(response, 400, (error as Error).message)
    }
    const type = request.headers['content-type'],
      accept = request.headers.accept,
      reason = request.headers['openpassword-reason']
    const headers = { ...(type ? { 'content-type': type } : {}), ...(accept ? { accept } : {}) }
    const asked = {
      method,
      path: mark < 0 ? target : target.slice(0, mark),
      ...(mark < 0 ? {} : { query: target.slice(mark + 1) }),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(body ? { body } : {}),
    }
    const same = createHash('sha256').update(JSON.stringify(asked)).digest('hex')
    for (const [what, held] of kept) if (!busy.has(what) && held.until <= now()) kept.delete(what)
    const given = request.headers['idempotency-key']
    // An earlier attempt under the remembered key may have reached the broker, or the API.
    const open = typeof given !== 'string' && kept.has(same)
    // One at a time: the first may yet fail to deliver its answer, and this one would then have to ask about it.
    if (typeof given !== 'string' && busy.has(same)) {
      trace?.('busy')
      response.setHeader('Retry-After', '5')
      return refuse(response, 409, 'The same request is being made. Send it again shortly')
    }
    const requestKey = typeof given === 'string' ? given : (kept.get(same)?.key ?? randomUUID())
    // A request with its own key leaves alone what is remembered for the same request without one.
    const mine = () => kept.get(same)?.key === requestKey
    const keys: Keys = {
      // Never shortened: a call that may still be waiting for the owner stays remembered.
      keep: (ms) => {
        if (typeof given !== 'string')
          kept.set(same, { key: requestKey, until: Math.max(now() + ms, mine() ? kept.get(same)!.until : 0) })
      },
      forget: () => {
        if (typeof given !== 'string' && mine()) kept.delete(same)
      },
    }
    const call = { ...asked, ...(typeof reason === 'string' ? { reason } : {}), idempotency_key: requestKey }
    let gone = response.destroyed
    response.once('close', () => {
      gone = true
      if (!response.writableFinished) trace?.('closed')
    })
    keys.keep(600000)
    if (typeof given === 'string') return ask(response, call, keys, () => gone, false)
    busy.add(same)
    try {
      await ask(response, call, keys, () => gone, open)
    } finally {
      busy.delete(same)
      trace?.('released')
    }
  }

  async function ask(response: ServerResponse, call: object, { keep, forget }: Keys, gone: () => boolean, open: boolean) {
    const until = now() + patience
    let answer: any
    try {
      answer = await send('/v1/apis/' + api + '/calls', call)
      while (answer.state === 'pending') {
        open = true
        keep(86400000)
        if (now() >= until) break
        await wait()
        // Asking again is what sends an approved call: not for a caller that has left and would never read the answer.
        if (gone()) return
        answer = await send('/v1/apis/' + api + '/calls', call)
      }
    } catch (error) {
      const { status, message } = error as { status?: number; message: string }
      // A refusal answers this attempt only: the broker may refuse before it looks up what an earlier one did.
      if (status && status < 500) {
        if (!open) forget()
        return refuse(response, status, message)
      }
      keep(600000)
      return refuse(response, 502, 'No answer from OpenPassword. The same request again asks about this call and does not send it twice')
    }
    if (answer.state === 'pending') {
      response.setHeader('Retry-After', '30')
      return refuse(response, 409, 'This call waits for the owner on the Approvals page. Send the same request again to resume it')
    }
    if (answer.state === 'sending') {
      response.setHeader('Retry-After', '5')
      return refuse(response, 409, 'This call is being made. Send the same request again shortly')
    }
    if (answer.state === 'answered' && typeof answer.body === 'string') {
      // Completion of the upstream call says nothing about the downstream write.
      // Keep the key and busy slot until the HTTP response finishes or is abandoned.
      keep(600000)
      if (gone() || response.destroyed || response.socket?.destroyed) return
      const drained = new Promise<boolean>((resolve) => {
        response.once('finish', () => resolve(true))
        response.once('close', () => resolve(false))
        response.once('error', () => resolve(false))
      })
      response.writeHead(answer.status, { ...answer.headers, 'cache-control': 'no-store' })
      response.end(Buffer.from(answer.body, 'base64'))
      if (await drained) {
        forget()
        trace?.('finished')
      }
      return
    }
    // Kept a while, so that a program that retries by itself does not send the call again.
    keep(600000)
    if (answer.state === 'answered')
      return refuse(response, 502, answer.withheld ?? 'This call was already made, with status ' + answer.status + '. Its answer is not kept')
    if (answer.state === 'unknown')
      return refuse(response, 502, 'The call may or may not have reached the API. Check there before asking again')
    return refuse(response, 403, 'The call was not answered: ' + answer.state)
  }
  listenLocal(listening, key, publish, forward, '')
}
