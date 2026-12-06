import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'

test('renaming preserves credentials, grants and pending approval decisions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-label-'))
  const origin = 'http://localhost:3000'
  let sends = 0
  const api = service(dir, origin, async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer synthetic-provider-input')
    sends++
    return Response.json({ data: { id: '123' } })
  })
  const db = new DatabaseSync(join(dir, 'vault.sqlite'), { readOnly: true })
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const login = async (token: string) =>
    String((await post('/admin/login', { token })).headers['set-cookie']).split(';')[0]
  const cookie = await login(readFileSync(join(dir, 'operator.token'), 'utf8'))
  const owner = { cookie, origin }
  const create = (label: string, headers = owner) =>
    post('/admin/connections', {
      provider: 'x',
      label,
      external_identity: 'example',
      secret: 'synthetic-provider-input',
    }, headers)
  const c = (await create('Original')).json().connection_id
  assert.ok(c)
  const labelPath = '/admin/connections/' + c + '/label'
  const viewer = (await post('/admin/members', { label: 'Viewer', role: 'viewer' }, owner)).json()
  const viewerHeaders = { cookie: await login(viewer.token), origin }
  assert.equal((await post(labelPath, { label: 'Denied' }, viewerHeaders)).statusCode, 403)
  const personal = (await create('Personal', viewerHeaders)).json().connection_id
  assert.ok(personal)
  const personalPath = '/admin/connections/' + personal + '/label'
  assert.equal((await post(personalPath, { label: 'Denied' }, owner)).statusCode, 403)
  assert.equal((await post(personalPath, { label: 'Mine' }, viewerHeaders)).statusCode, 200)
  const editor = (await post('/admin/members', { label: 'Shared reader', role: 'editor' }, owner)).json()
  const editorHeaders = { cookie: await login(editor.token), origin }
  const share = await post('/admin/connections/' + personal + '/sharing', {
    label: 'Mine', visibility: 'specific', recipients: [editor.member_id],
  }, viewerHeaders)
  assert.equal(share.statusCode, 200)
  assert.equal((await post(personalPath, { label: 'Denied' }, editorHeaders)).statusCode, 403)
  assert.equal((await post(labelPath, { label: 'Denied' }, {
    ...owner, origin: 'https://example.com',
  })).statusCode, 403)
  for (const body of [{ label: 'Bad\n' }, { label: '\u0000Bad' }, { label: ' ' }, { label: 'x'.repeat(201) }, { label: 'Valid', recipients: [] }])
    assert.equal((await post(labelPath, body, owner)).statusCode, 422)

  const pair = (await post('/v1/device/authorizations', { device_name: 'Example client' }, {
    'openpassword-protocol-version': '1',
  })).json()
  const issue = await post('/admin/grants', {
    label: 'Example client', connection_id: c, operations: ['x.publish'], hours: 2,
    user_code: pair.user_code,
  }, owner)
  assert.equal(issue.statusCode, 200)
  const device = (await post('/v1/device/token', { device_code: pair.device_code }, {
    'openpassword-protocol-version': '1',
  })).json()
  const agent = {
    authorization: 'Bearer ' + device.access_token,
    'openpassword-protocol-version': '1',
    'openpassword-capabilities': 'expected-binding',
  }
  assert.equal((await post(labelPath, { label: 'Denied' }, agent)).statusCode, 401)

  const callback = 'https://app.example.com/callback'
  const app = (await post('/admin/apps', {
    label: 'Example app', callback, audience: 'app.example.com', days: 1,
  }, owner)).json().id
  assert.equal((await post('/admin/apps/' + app, { active: true }, owner)).statusCode, 200)
  const verifier = 'v'.repeat(43)
  const query = new URLSearchParams({
    application_id: app, redirect_uri: callback, state: 's'.repeat(43),
    code_challenge_method: 'S256', classes: '',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })
  const jump = new URL(String((await api.inject({ url: '/delegate?' + query })).headers.location))
  const page = await api.inject({ url: jump.pathname + jump.search, headers: owner })
  const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)?.[1]
  assert.ok(csrf)
  const confirmation = await post('/delegate/confirm', { csrf, attempt: jump.searchParams.get('attempt') }, owner)
  const code = new URL(String(confirmation.headers.location)).searchParams.get('code')
  const exchange = await post('/delegate/exchange', {
    grant_type: 'authorization_code', application_id: app, redirect_uri: callback,
    code, code_verifier: verifier,
  })
  assert.equal(exchange.statusCode, 200)
  assert.equal((await post(labelPath, { label: 'Denied' }, {
    authorization: 'Bearer ' + exchange.json().delegation,
  })).statusCode, 401)

  const invoke = (key: string) => post('/v1/operations/x.publish:invoke', {
    connection_id: c, operation_id: 'x.publish', idempotency_key: key,
    arguments: { text: 'Example' },
    expect: { external_identity: 'example', connection_revision: '1' },
  }, agent)
  const allowed = (await invoke('first-write')).json()
  const denied = (await invoke('second-write')).json()
  assert.equal(allowed.status, 'approval_required')
  assert.equal(denied.status, 'approval_required')
  const row = (table: 'runs' | 'connections', id: string) =>
    db.prepare('SELECT * FROM ' + table + ' WHERE id=?').get(id)
  const grants = () => db.prepare('SELECT * FROM grants WHERE connection_id=?').all(c)
  const allowedBefore = row('runs', allowed.execution_id)
  const deniedBefore = row('runs', denied.execution_id)
  assert.ok(allowedBefore && deniedBefore)
  const oldConnection = row('connections', c)
  assert.ok(oldConnection)
  const oldGrants = grants()
  const keyed = { ...owner, 'idempotency-key': 'rename-connection-0001' }
  assert.equal((await post(labelPath, { label: '  Updated  ' }, keyed)).statusCode, 200)
  assert.equal((await post(labelPath, { label: '  Updated  ' }, keyed)).headers['openpassword-replayed'], 'true')
  assert.equal((await post(labelPath, { label: 'Different' }, keyed)).json().code, 'write_key_reused')
  assert.equal((await post(labelPath, { label: 'Updated' }, owner)).statusCode, 200)
  assert.deepEqual({ ...row('connections', c) }, { ...oldConnection, label: 'Updated' })
  assert.deepEqual(grants(), oldGrants)
  assert.deepEqual(row('runs', allowed.execution_id), allowedBefore)
  assert.deepEqual(row('runs', denied.execution_id), deniedBefore)
  const events = db.prepare("SELECT subject FROM events WHERE action='Connection label updated' AND subject=?").all(c)
  assert.equal(events.length, 1)

  const other = (await post('/admin/workspaces', { label: 'Other' }, owner)).json()
  assert.equal((await post('/admin/switch', other, owner)).statusCode, 200)
  assert.equal((await post(labelPath, { label: 'Denied' }, owner)).statusCode, 404)
  assert.equal((await post('/admin/switch', { id: 'default' }, owner)).statusCode, 200)
  assert.equal((await post('/admin/approvals/' + allowed.execution_id, { approve: true }, owner)).statusCode, 200)
  assert.equal((await post('/admin/approvals/' + denied.execution_id, { approve: false }, owner)).statusCode, 200)
  const completed = (await invoke('first-write')).json()
  assert.equal(completed.status, 'confirmed')
  assert.equal(completed.result.post_id, '123')
  assert.equal((await invoke('second-write')).json().status, 'refused')
  assert.equal(sends, 1)
  assert.equal((await api.inject({ method: 'DELETE', url: '/admin/connections/' + c, headers: owner })).statusCode, 200)
  assert.equal((await post(labelPath, { label: 'Denied' }, owner)).statusCode, 409)
})
