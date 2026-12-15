import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { verifyUpgradeChecksums } from '../server/upgrade-checksums.ts'

test('signed raw checksums bind the complete expected set to exact artifact bytes', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const bytes = Buffer.from('synthetic artifact')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const expected = [{ name: 'release.tar.gz', sha256, size: bytes.length }]
  const artifacts = new Map([['release.tar.gz', bytes]])
  const check = (text: string, values = expected, objects = artifacts) => {
    const raw = Buffer.from(text)
    return verifyUpgradeChecksums(raw, sign(null, raw, privateKey), publicKey, values, objects)
  }
  const valid = `${sha256}  release.tar.gz\n`
  assert.equal(check(valid), true)
  for (const bad of [valid.trimEnd(), valid.replace('\n', '\r\n'), valid + valid,
    `${sha256}  ../release.tar.gz\n`, `${sha256.toUpperCase()}  release.tar.gz\n`,
    `${sha256} release.tar.gz\n`, `${sha256}  other.tar.gz\n`]) assert.equal(check(bad), false)
  assert.equal(check(valid, [{ ...expected[0], size: bytes.length + 1 }]), false)
  assert.equal(check(valid, expected, new Map([['release.tar.gz', Buffer.from('changed')]])), false)
  const altered = Buffer.from(bytes)
  altered[0] ^= 1
  assert.equal(check(valid, expected, new Map([['release.tar.gz', altered]])), false)
  assert.equal(check(valid, [...expected, expected[0]]), false)
  const pair = `${sha256}  Release.tar.gz\n${sha256}  release.tar.gz\n`
  assert.equal(check(pair, [{ name: 'Release.tar.gz', sha256, size: bytes.length }, expected[0]],
    new Map([['Release.tar.gz', bytes], ['release.tar.gz', bytes]])), false)
  const raw = Buffer.from(valid), sig = sign(null, raw, privateKey)
  assert.equal(verifyUpgradeChecksums(Buffer.from(valid + '\n'), sig, publicKey, expected, artifacts), false)
  assert.equal(verifyUpgradeChecksums(raw, sig.subarray(0, 63), publicKey, expected, artifacts), false)
  assert.equal(verifyUpgradeChecksums(raw, sig, generateKeyPairSync('ed25519').publicKey, expected, artifacts), false)
})
