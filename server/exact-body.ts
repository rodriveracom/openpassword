// Forwarding a request in the caller's own bytes. Allowed only where no reader of those bytes can take them to say
// anything but what the broker validated, held to the lease and reserved for.
import { visit } from 'jsonc-parser'
import { Refusal } from './refusal.ts'

function refuse(why: string): never {
  throw new Refusal(422, why)
}
// The members that bound what a model may write.
const bounds = new Set(['max_tokens', 'max_completion_tokens'])

// A number as its digits and power of ten, so that two spellings of one value compare equal and no others do.
function decimal(literal: string) {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal)
  if (!m) return undefined
  const all = (m[2] + (m[3] ?? '')).replace(/^0+/, '')
  const digits = all.replace(/0+$/, '')
  if (!digits) return '0'
  return m[1] + digits + 'e' + (Number(m[4] ?? 0) - (m[3]?.length ?? 0) + all.length - digits.length)
}
// Whether the broker's reading of a number is the number written. One too large, too small or too precise for that
// reading could mean something else to the provider, which is sent the digits themselves.
function heldExactly(literal: string) {
  const read = Number(literal)
  return Number.isFinite(read) && decimal(literal) === decimal(String(read))
}

// Readers differ on which of two equal names counts, so a name given twice in any object is refused. A bound must also
// be written as a plain whole number: another spelling could be rounded to a different value elsewhere.
function inspect(text: string) {
  const objects: Set<string>[] = []
  let member = '',
    problem = ''
  try {
    visit(
      text,
      {
        onObjectBegin: () => {
          objects.push(new Set())
          member = ''
        },
        onObjectEnd: () => {
          objects.pop()
        },
        onObjectProperty: (property) => {
          const seen = objects[objects.length - 1]
          if (seen.has(property)) problem ||= 'The request names a field twice'
          seen.add(property)
          member = objects.length === 1 && bounds.has(property) ? property : ''
        },
        onLiteralValue: (value, offset, length) => {
          const literal = text.slice(offset, offset + length)
          if (member && !/^[0-9]+$/.test(literal))
            problem ||= 'Write ' + member + ' as a plain whole number'
          if (typeof value === 'number' && !heldExactly(literal))
            problem ||= 'A number in the request cannot be held exactly'
          member = ''
        },
        onError: () => {
          problem ||= 'The request is not plain JSON'
        },
      },
      { disallowComments: true },
    )
  } catch {
    refuse('The request is nested too deeply')
  }
  if (problem) refuse(problem)
}

// The received bytes as text, which encodes back to exactly those bytes. `defaults` are the members validation supplies
// where the caller left them out, each meaning what leaving it out means to the provider.
export function exactText(
  bytes: Buffer | undefined,
  validated: object,
  canonical: (value: unknown) => string,
  defaults: object = {},
) {
  if (!bytes) refuse('Send the request as JSON')
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    refuse('The request must not begin with a byte order mark')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    refuse('The request must be valid UTF-8')
  }
  inspect(text)
  // Validation must have neither dropped, changed nor supplied anything else. A member named `__proto__` never gets
  // this far: the JSON parser refuses it.
  if (canonical(validated) !== canonical({ ...defaults, ...(JSON.parse(text) as object) }))
    refuse('The request cannot be forwarded as it is written')
  return text
}

// One more member at the end of the object, every byte given left where it was. The object has members already and
// does not hold this one.
export function withMember(text: string, name: string, value: unknown) {
  const end = text.lastIndexOf('}')
  return text.slice(0, end) + ',' + JSON.stringify(name) + ':' + JSON.stringify(value) + text.slice(end)
}
