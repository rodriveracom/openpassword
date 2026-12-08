import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ConnectorReadError } from './connector-reads.js'
import { hiddenCharacters } from './plain-text.js'

// A WhatsApp message from an approved template, sent from the connection's one configured sender.
export const twilioTemplateSend = 'twilio.messages.send_template'
const requestMax = 8 * 1024
const answerMax = 64 * 1024
const variablesMax = 10
const valueMax = 200
const number = z.string().regex(/^whatsapp:\+[1-9][0-9]{6,14}$/)
// The owner lists each template the connection may send as `template:HX…`, optionally `=` and a name to show.
const templateResource = /^template:(HX[0-9a-f]{32})(?:=(.{1,80}))?$/u
// Twilio names a message SM… or, with media, MM…, in either case of hex.
const messageSid = /^(?:SM|MM)[0-9a-fA-F]{32}$/
const templateInput = z.strictObject({
  to: number,
  content_sid: z.string().regex(/^HX[0-9a-f]{32}$/),
  variables: z.unknown().optional(),
})

// Refused before anything is sent. The words are fixed: no number or provider text is echoed.
export class ConnectorSendRefusal extends ConnectorReadError {}
// The provider may have sent the message. The outcome stays unknown and is kept under the invocation's key, so
// asking again under that key does not send again. A new key is a new send: reconcile with the provider first.
export class ConnectorSendUnknown extends Error {}

// Names and values are checked one by one and kept as pairs, so no name can reach an object's prototype.
function templateVariables(value: unknown): [string, string][] {
  if (value === undefined) return []
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype)
    throw new ConnectorSendRefusal('twilio_request_invalid')
  const pairs = Object.entries(value)
  if (pairs.length > variablesMax || Object.getOwnPropertySymbols(value).length)
    throw new ConnectorSendRefusal('twilio_request_invalid')
  for (const [name, text] of pairs)
    if (
      !/^[A-Za-z0-9_]{1,40}$/.test(name) ||
      typeof text !== 'string' ||
      Array.from(text).length > valueMax ||
      // The owner approves the values as shown, so nothing in them may be hidden from view.
      hiddenCharacters(text)
    )
      throw new ConnectorSendRefusal('twilio_request_invalid')
  return pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) as [string, string][]
}

const refusal = (status: number) =>
  status === 401 || status === 403
    ? 'twilio_credential_refused'
    : status >= 400 && status < 500 && ![408, 499].includes(status)
      ? 'twilio_request_refused'
      : null

export function confirmationDigest(message_sid: string) {
  return 'sha256:' + createHash('sha256').update(JSON.stringify({ message_sid })).digest('hex')
}

export function twilioTemplatePlan(args: Record<string, unknown>, resources: string[], secret: string) {
  let size: number
  try {
    size = Buffer.byteLength(JSON.stringify(args))
  } catch {
    throw new ConnectorSendRefusal('twilio_request_invalid')
  }
  if (size > requestMax) throw new ConnectorSendRefusal('twilio_request_invalid')
  const parsed = templateInput.safeParse(args)
  if (!parsed.success) throw new ConnectorSendRefusal('twilio_request_invalid')
  const variables = templateVariables(parsed.data.variables)
  // The caller never names the sender: it is the one number configured on the connection.
  const senders = resources.filter((v) => number.safeParse(v).success)
  if (senders.length !== 1) throw new ConnectorSendRefusal('twilio_resource_unavailable')
  // Only a template the owner listed on the connection is sent, so the approval names content the owner chose.
  const listed = new Map<string, string | null>()
  for (const value of resources) {
    const match = templateResource.exec(value)
    if (match && !hiddenCharacters(match[2] ?? '')) listed.set(match[1], match[2]?.trim() || null)
  }
  if (!listed.has(parsed.data.content_sid))
    throw new ConnectorSendRefusal('twilio_template_not_allowed')
  const [account, user, password, ...extra] = secret.split(':')
  if (
    !/^AC[0-9a-f]{32}$/i.test(account) ||
    !user ||
    extra.length ||
    (password !== undefined && (!/^SK[0-9a-f]{32}$/i.test(user) || !password))
  )
    throw new ConnectorSendRefusal('twilio_credential_unavailable')
  const form = new URLSearchParams({
    From: senders[0],
    To: parsed.data.to,
    ContentSid: parsed.data.content_sid,
  })
  if (variables.length) form.set('ContentVariables', JSON.stringify(Object.fromEntries(variables)))
  const url = new URL('https://api.twilio.com/2010-04-01/Accounts/' + account + '/Messages.json')
  const init = {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization:
        'Basic ' +
        Buffer.from(password === undefined ? account + ':' + user : user + ':' + password).toString('base64'),
    },
    body: form.toString(),
    redirect: 'error' as const,
    signal: AbortSignal.timeout(15000),
  }
  return {
    url,
    init,
    sender: senders[0],
    template_name: listed.get(parsed.data.content_sid) ?? null,
    // `authorize` runs just before the provider is called and may throw to stop it.
    async send(transport: typeof fetch, authorize: () => void) {
      authorize()
      let response: Response
      try {
        response = await transport(url, init)
      } catch {
        throw new ConnectorSendUnknown('provider_unavailable')
      }
      if (!response.ok) {
        await response.body?.cancel()
        const refused = refusal(response.status)
        if (refused) throw new ConnectorSendRefusal(refused)
        throw new ConnectorSendUnknown('provider_unavailable')
      }
      const answer = await readAnswer(response)
      const message_sid = answer?.sid,
        status = answer?.status
      if (
        typeof message_sid !== 'string' ||
        !messageSid.test(message_sid) ||
        typeof status !== 'string' ||
        !/^[a-z_]{1,20}$/.test(status)
      )
        throw new ConnectorSendUnknown('provider_answer_unreadable')
      return { message_sid, status, confirmation_digest: confirmationDigest(message_sid) }
    },
  }
}

async function readAnswer(response: Response): Promise<Record<string, unknown> | null> {
  if (!response.body) return null
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > answerMax) {
        await reader.cancel()
        return null
      }
      chunks.push(chunk.value)
    }
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
}
