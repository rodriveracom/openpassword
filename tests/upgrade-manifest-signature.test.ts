import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { verifyUpgradeManifestSignature } from '../server/upgrade-manifest-signature.ts'

test('manifest signature verifies the bounded exact domain-prefixed bytes', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const raw = Buffer.from('{"version":"1.2.3"}\n')
  const prefix = Buffer.from('zeo.release-manifest/v1\0')
  const message = Buffer.concat([prefix, raw])
  const signature = sign(null, message, privateKey)
  const check = (bytes: Uint8Array, sig = signature, key = publicKey) =>
    verifyUpgradeManifestSignature(bytes, sig, key)
  assert.equal(check(raw), true)
  assert.equal(check(Buffer.from('{"version":"1.2.4"}\n')), false)
  assert.equal(check(raw, sign(null, raw, privateKey)), false)
  assert.equal(check(raw, sign(null, Buffer.concat([prefix, message]), privateKey)), false)
  assert.equal(check(raw, sign(null, createHash('sha256').update(message).digest(), privateKey)), false)
  assert.equal(check(raw, signature.subarray(0, 63)), false)
  assert.equal(check(raw, signature, generateKeyPairSync('ed25519').publicKey), false)
  for (const [length, accepted] of [[0, false], [65536, true], [65537, false]] as const) {
    const bytes = Buffer.alloc(length, 0x61)
    const sig = sign(null, Buffer.concat([prefix, bytes]), privateKey)
    assert.equal(check(bytes, sig), accepted)
  }
  assert.equal(check(raw, signature, privateKey), false)
  const ec = generateKeyPairSync('ec', { namedCurve: 'secp224r1' })
  let ecSignature = Buffer.alloc(0)
  for (let attempt = 0; attempt < 1024 && ecSignature.length !== 64; attempt++) {
    ecSignature = sign('sha256', message, ec.privateKey)
  }
  assert.equal(ecSignature.length, 64, 'could not generate a 64-byte DER EC signature')
  assert.equal(verify(null, message, ec.publicKey, ecSignature), true)
  assert.equal(check(raw, ecSignature, ec.publicKey), false)
})

test('accepts the independent Nonlinear manifest vector and rejects changed bytes', () => {
  const fixture = (name: string) => readFileSync(new URL(`./fixtures/manifest-v1/${name}`, import.meta.url))
  const raw = fixture('manifest.json')
  const signature = Buffer.from(fixture('signature.hex').toString().trim(), 'hex')
  const publicBytes = Buffer.from(fixture('public-key.hex').toString().trim(), 'hex')
  const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicBytes]), format: 'der', type: 'spki' })
  assert.equal(verifyUpgradeManifestSignature(raw, signature, key), true)
  const changed = Buffer.from(raw)
  changed[changed.length - 1] ^= 1
  assert.equal(verifyUpgradeManifestSignature(changed, signature, key), false)
})
