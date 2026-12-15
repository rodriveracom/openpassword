import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { service } from '../server/service.ts'

test('upgrade admission requires an owner session, same origin, and a single-use confirmation; helper remains held', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-upgrade-'))
  const origin = 'http://localhost:3000'
  const api = service(dir, origin)
  t.after(async () => { await api.close(); rmSync(dir, { recursive: true, force: true }) })
  const login = await api.inject({ method: 'POST', url: '/admin/login', payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') } })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  const get = (c: string) => api.inject({ method: 'POST', url: '/admin/upgrade/challenge', payload: {}, headers: { cookie: c, origin } })
  const post = (payload: Record<string, unknown>, headers: Record<string, string> = {}) => api.inject({ method: 'POST', url: '/admin/upgrade', payload, headers: { cookie, origin, ...headers } })
  assert.equal((await get('')).statusCode, 401)
  assert.equal((await api.inject({ method: 'POST', url: '/admin/upgrade/challenge', payload: {}, headers: { cookie } })).statusCode, 403)
  assert.equal((await api.inject({ method: 'POST', url: '/admin/upgrade/challenge', payload: {}, headers: { cookie, origin: 'https://other.example' } })).statusCode, 403)
  assert.equal((await api.inject({ method: 'GET', url: '/admin/upgrade/challenge', headers: { cookie } })).statusCode, 404)
  const challenge = (await get(cookie)).json().challenge
  assert.equal((await post({ challenge, confirm: true }, { origin: 'https://other.example' })).statusCode, 403)
  assert.equal((await post({ challenge, confirm: true, command: 'anything' })).statusCode, 422)
  assert.equal((await post({ challenge, confirm: false })).statusCode, 422)
  assert.equal((await post({ challenge: 'invalid', confirm: true })).statusCode, 422)
  assert.equal((await post({ challenge, confirm: true })).statusCode, 503)
  assert.equal((await post({ challenge, confirm: true })).statusCode, 403)
  const next = (await get(cookie)).json().challenge
  assert.notEqual(next, challenge)
  assert.equal((await post({ challenge: next, confirm: true }, { 'sec-fetch-site': 'cross-site' })).statusCode, 403)
  const withoutOrigin = await api.inject({ method: 'POST', url: '/admin/upgrade', payload: { challenge: next, confirm: true }, headers: { cookie } })
  assert.equal(withoutOrigin.statusCode, 403)
  const otherLogin = await api.inject({ method: 'POST', url: '/admin/login', payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') } })
  const otherCookie = String(otherLogin.headers['set-cookie']).split(';')[0]
  const wrongSession = await api.inject({ method: 'POST', url: '/admin/upgrade', payload: { challenge: next, confirm: true }, headers: { cookie: otherCookie, origin } })
  assert.equal(wrongSession.statusCode, 403)
  const simultaneous = await Promise.all([post({ challenge: next, confirm: true }), post({ challenge: next, confirm: true })])
  assert.deepEqual(simultaneous.map((r) => r.statusCode).sort(), [403, 503])
  for (const role of ['editor', 'viewer']) {
    const made = await api.inject({ method: 'POST', url: '/admin/members', payload: { label: role, role }, headers: { cookie } })
    const memberLogin = await api.inject({ method: 'POST', url: '/admin/login', payload: { token: made.json().token } })
    const memberCookie = String(memberLogin.headers['set-cookie']).split(';')[0]
    assert.equal((await get(memberCookie)).statusCode, 403)
    const denied = await api.inject({ method: 'POST', url: '/admin/upgrade', payload: { challenge: next, confirm: true }, headers: { cookie: memberCookie, origin } })
    assert.equal(denied.statusCode, 403)
    assert.equal(denied.json().detail, role === 'editor' ? 'Owner required' : 'Workspace editor required')
  }
  const valid = (await get(cookie)).json().challenge as string
  const wrong = (valid[0] === '0' ? '1' : '0') + valid.slice(1)
  assert.equal((await post({ challenge: wrong, confirm: true })).statusCode, 403)
  assert.equal((await post({ challenge: valid, confirm: true })).statusCode, 403)
  const keyedHeaders = { cookie, origin, 'idempotency-key': 'upgrade-test-key-123' }
  const issue = () => api.inject({ method: 'POST', url: '/admin/upgrade/challenge', payload: {}, headers: keyedHeaders })
  const first = await issue()
  const second = await issue()
  assert.equal(first.statusCode, 200)
  assert.equal(second.statusCode, 200)
  assert.notEqual(first.json().challenge, second.json().challenge)
  const keyedPost = () => api.inject({ method: 'POST', url: '/admin/upgrade', payload: { challenge: second.json().challenge, confirm: true }, headers: keyedHeaders })
  assert.equal((await keyedPost()).statusCode, 503)
  assert.equal((await keyedPost()).statusCode, 403)
  const expires = (await get(cookie)).json().challenge
  const start = Date.now()
  t.mock.method(Date, 'now', () => start + 300001)
  assert.equal((await post({ challenge: expires, confirm: true })).statusCode, 403)

})
