// OpenSSH user certificates (PROTOCOL.certkeys) for one Ed25519 key, one principal and a short lifetime. The caller
// states what is allowed; this module never signs bytes it was handed, only a certificate it has built itself.
import { createPublicKey, randomBytes, sign, type KeyObject } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'

export type SshCode = 'ssh_public_key_invalid' | 'ssh_lifetime_invalid' | 'ssh_target_invalid'
export class SshError extends Error {
  readonly code: SshCode
  constructor(code: SshCode, detail: string) {
    super(code + ': ' + detail)
    this.code = code
  }
}

const KEY = 'ssh-ed25519'
const CERTIFICATE = 'ssh-ed25519-cert-v01@openssh.com'
const USER_CERTIFICATE = 1
// A certificate starts this long before it is issued, so that a host whose clock is a little behind accepts it.
const BACKDATE = 60
export const LIFETIME = { least: 60, most: 3600 }

function uint32(value: number) {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(value)
  return out
}
function uint64(value: bigint) {
  const out = Buffer.alloc(8)
  out.writeBigUInt64BE(value)
  return out
}
function string(value: string | Buffer) {
  const bytes = Buffer.from(value)
  return Buffer.concat([uint32(bytes.length), bytes])
}

// The 32 key bytes of exactly one `ssh-ed25519 BASE64` line: no options, comment, second line or trailing bytes.
export function publicKey(line: string) {
  const match = /^ssh-ed25519 ([A-Za-z0-9+/]{68})$/.exec(line)
  const blob = match ? Buffer.from(match[1], 'base64') : Buffer.alloc(0)
  const head = string(KEY)
  if (
    blob.length !== head.length + 36 ||
    !blob.subarray(0, head.length).equals(head) ||
    blob.readUInt32BE(head.length) !== 32 ||
    blob.toString('base64') !== match![1]
  )
    throw new SshError('ssh_public_key_invalid', 'Expected one ssh-ed25519 public key')
  return blob.subarray(head.length + 4)
}

// The public line of an Ed25519 key, for a host's list of certificate authorities.
export function authorityLine(key: KeyObject) {
  return KEY + ' ' + authorityBlob(key).toString('base64')
}
function authorityBlob(key: KeyObject) {
  if (key.asymmetricKeyType !== 'ed25519')
    throw new SshError('ssh_target_invalid', 'An Ed25519 signing key is required')
  // Either half of the pair names the same public key.
  const jwk = (key.type === 'private' ? createPublicKey(key) : key).export({ format: 'jwk' })
  return Buffer.concat([string(KEY), string(Buffer.from(String(jwk.x), 'base64url'))])
}

function address(text: string) {
  if (isIPv4(text))
    return {
      bits: 32,
      narrowest: 29,
      value: text.split('.').reduce((sum, part) => (sum << 8n) | BigInt(part), 0n),
    }
  // Zone names and embedded IPv4 are refused: a host would not match them the way they read.
  if (!isIPv6(text) || text.includes('%') || text.includes('.')) return undefined
  const [head, tail] = text.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
  return {
    bits: 128,
    narrowest: 64,
    value: groups.reduce((sum, group) => (sum << 16n) | BigInt('0x' + group), 0n),
  }
}
// One to four network prefixes, each IPv4 /29 or narrower or IPv6 /64 or narrower, written without host bits.
export function sources(list: readonly string[]) {
  const bad = () => new SshError('ssh_target_invalid', 'Expected one to four narrow source prefixes')
  if (list.length < 1 || list.length > 4) throw bad()
  for (const entry of list) {
    const match = /^([0-9a-fA-F:.]+)\/([1-9][0-9]{0,2})$/.exec(entry)
    const parsed = match && address(match[1])
    const length = match ? Number(match[2]) : 0
    if (!parsed || length < parsed.narrowest || length > parsed.bits) throw bad()
    if (parsed.value & ((1n << BigInt(parsed.bits - length)) - 1n)) throw bad()
  }
  return list.join(',')
}
// The account a certificate admits. Never root.
export function principal(name: string) {
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(name) || name === 'root')
    throw new SshError('ssh_target_invalid', 'Expected one account name other than root')
  return name
}

export type Intent = {
  publicKey: string
  serial: bigint
  keyId: string
  principal: string
  sources: readonly string[]
  // Seconds since 1970.
  issuedAt: number
  lifetime: number
  // No certificate outlives this, whatever the lifetime asks.
  notAfter: number
}
// Builds and signs the certificate. It carries one critical option, `source-address`, and no extensions, so it grants
// no terminal and no forwarding; which command runs is for the host to decide.
export function userCertificate(authority: KeyObject, intent: Intent) {
  if (authority.type !== 'private')
    throw new SshError('ssh_target_invalid', 'An Ed25519 signing key is required')
  const signer = authorityBlob(authority)
  const key = publicKey(intent.publicKey)
  const { issuedAt, lifetime, notAfter, serial } = intent
  if (
    !Number.isSafeInteger(lifetime) ||
    lifetime < LIFETIME.least ||
    lifetime > LIFETIME.most ||
    !Number.isSafeInteger(issuedAt) ||
    !Number.isSafeInteger(notAfter) ||
    issuedAt <= BACKDATE ||
    notAfter <= issuedAt
  )
    throw new SshError('ssh_lifetime_invalid', 'The lifetime is outside what is allowed')
  if (serial < 1n || serial >= 1n << 63n || !/^[A-Za-z0-9:._-]{1,200}$/.test(intent.keyId))
    throw new SshError('ssh_target_invalid', 'Invalid serial or key identifier')
  const validAfter = issuedAt - BACKDATE
  const validBefore = Math.min(issuedAt + lifetime, notAfter)
  const signed = Buffer.concat([
    string(CERTIFICATE),
    string(randomBytes(32)),
    string(key),
    uint64(serial),
    uint32(USER_CERTIFICATE),
    string(intent.keyId),
    string(string(principal(intent.principal))),
    uint64(BigInt(validAfter)),
    uint64(BigInt(validBefore)),
    // An option's value is itself a string inside the option's data.
    string(Buffer.concat([string('source-address'), string(string(sources(intent.sources)))])),
    string(''),
    string(''),
    string(signer),
  ])
  const signature = Buffer.concat([string(KEY), string(sign(null, signed, authority))])
  const certificate = Buffer.concat([signed, string(signature)])
  return {
    line: CERTIFICATE + ' ' + certificate.toString('base64'),
    validAfter,
    validBefore,
  }
}
