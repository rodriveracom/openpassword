import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'

// Workspaces named and ordered as the owner's list of teams has them. Synthetic names only.
const version = { 'openpassword-protocol-version': '1' }

test('the owner names and orders workspaces; the list and the switcher follow that order', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-wsorder-'))
  const api = service(dir, 'http://localhost:3000')
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (url: string, payload?: object, headers: Record<string, string> = {}) =>
    api.inject({ method: payload ? 'POST' : 'GET', url, payload, headers: { ...version, ...headers } })
  const login = async (token: string) => ({
    cookie: String((await send('/admin/login', { token })).headers['set-cookie']).split(';')[0],
  })
  const owner = await login(readFileSync(join(dir, 'operator.token'), 'utf8'))
  const listed = async (as = owner) =>
    (await send('/admin/workspace', undefined, as)).json().workspaces.map((w: { label: string }) => w.label)
  const make = async (label: string) => String((await send('/admin/workspaces', { label }, owner)).json().id)

  // Before any order, by name.
  const zulu = await make('Zulu team'),
    alpha = await make('alpha team'),
    mike = await make('Mike team')
  assert.deepEqual(await listed(), ['alpha team', 'Mike team', 'My workspace', 'Zulu team'])

  // The owner's order: the named ones first, in that order; the rest after, by name.
  const ordered = await send('/admin/workspaces/order', { ids: [mike, zulu, alpha] }, owner)
  assert.equal(ordered.statusCode, 200, ordered.body)
  assert.deepEqual(
    ordered.json().workspaces.map((w: { label: string }) => w.label),
    ['Mike team', 'Zulu team', 'alpha team', 'My workspace'],
  )
  assert.deepEqual(await listed(), ['Mike team', 'Zulu team', 'alpha team', 'My workspace'])
  // A new order replaces the old one whole.
  await send('/admin/workspaces/order', { ids: ['default', alpha] }, owner)
  assert.deepEqual(await listed(), ['My workspace', 'alpha team', 'Mike team', 'Zulu team'])

  // Renamed in place; its place and id stay.
  const renamed = await send('/admin/workspaces/' + alpha, { label: 'Alpha' }, owner)
  assert.deepEqual(renamed.json(), { id: alpha, label: 'Alpha' })
  assert.deepEqual(await listed(), ['My workspace', 'Alpha', 'Mike team', 'Zulu team'])

  // Refused: an unknown workspace, one named twice, an empty list, an empty name; nothing changes.
  for (const [url, body, status] of [
    ['/admin/workspaces/order', { ids: [alpha, 'nowhere'] }, 404],
    ['/admin/workspaces/order', { ids: [alpha, alpha] }, 422],
    ['/admin/workspaces/order', { ids: [] }, 422],
    ['/admin/workspaces/order', { ids: [alpha], extra: 1 }, 422],
    ['/admin/workspaces/nowhere', { label: 'X' }, 404],
    ['/admin/workspaces/' + alpha, { label: '' }, 422],
  ] as const)
    assert.equal((await send(url, body, owner)).statusCode, status, url + ' ' + JSON.stringify(body))
  assert.deepEqual(await listed(), ['My workspace', 'Alpha', 'Mike team', 'Zulu team'])

  // A member sees only its own workspace and can neither order nor rename.
  const editor = (await send('/admin/members', { role: 'editor', label: 'Team editor' }, owner)).json()
  const member = await login(editor.token)
  assert.deepEqual(await listed(member), ['My workspace'])
  assert.equal((await send('/admin/workspaces/order', { ids: [zulu] }, member)).statusCode, 403)
  assert.equal((await send('/admin/workspaces/' + zulu, { label: 'Mine' }, member)).statusCode, 403)

  // The order is kept in the database, beside the workspaces, not in their rows.
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(() => db.close())
  assert.deepEqual(
    db.prepare('SELECT id FROM workspace_positions ORDER BY position').all().map((r) => r.id),
    ['default', alpha],
  )
  assert.deepEqual(
    db.prepare('PRAGMA table_info(workspaces)').all().map((c) => c.name),
    ['id', 'label'],
  )
})

test('a release rolled back to over an ordered database still starts, adds and lists workspaces', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-wsorder-back-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const open = async () => {
    const api = service(dir, 'http://localhost:3000')
    const send = (url: string, payload?: object, headers: Record<string, string> = {}) =>
      api.inject({ method: payload ? 'POST' : 'GET', url, payload, headers: { ...version, ...headers } })
    const owner = {
      cookie: String(
        (await send('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') })).headers['set-cookie'],
      ).split(';')[0],
    }
    const labels = async () =>
      (await send('/admin/workspace', undefined, owner)).json().workspaces.map((w: { label: string }) => w.label)
    return { api, send, owner, labels }
  }
  // This build, with an order set.
  const now = await open()
  const zulu = String((await now.send('/admin/workspaces', { label: 'Zulu team' }, now.owner)).json().id)
  assert.equal((await now.send('/admin/workspaces/order', { ids: [zulu, 'default'] }, now.owner)).statusCode, 200)
  assert.deepEqual(await now.labels(), ['Zulu team', 'My workspace'])
  await now.api.close()
  // The release before, over the same file: these are its statements as it runs them (store.ts at start, service.ts to
  // add a workspace and to list them), positional two-column writes and a read of every column.
  const before = new DatabaseSync(join(dir, 'vault.sqlite'))
  before.exec("INSERT OR IGNORE INTO workspaces VALUES('default','My workspace');")
  before.prepare('INSERT INTO workspaces VALUES(?,?)').run('w-back', 'Added after going back')
  assert.deepEqual(
    before.prepare('SELECT * FROM workspaces ORDER BY label').all().map((r) => Object.keys(r).sort().join()),
    ['id,label', 'id,label', 'id,label'],
  )
  before.close()
  // Forward again: the order set before is kept, and the workspace added meanwhile has no place yet, so comes after.
  const again = await open()
  t.after(() => again.api.close())
  assert.deepEqual(await again.labels(), ['Zulu team', 'My workspace', 'Added after going back'])
})

test('a database made before workspaces had an order opens with every workspace in place, by name', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-wsorder-old-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // A vault as this build makes it, then taken back to the shape before: no table of places.
  await service(dir, 'http://localhost:3000').close()
  const old = new DatabaseSync(join(dir, 'vault.sqlite'))
  old.exec(`DROP TABLE workspace_positions; INSERT INTO workspaces VALUES('w-2','A team');`)
  old.close()
  const api = service(dir, 'http://localhost:3000')
  t.after(() => api.close())
  const send = (url: string, payload?: object, headers: Record<string, string> = {}) =>
    api.inject({ method: payload ? 'POST' : 'GET', url, payload, headers: { ...version, ...headers } })
  const owner = {
    cookie: String(
      (await send('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') })).headers['set-cookie'],
    ).split(';')[0],
  }
  const view = (await send('/admin/workspace', undefined, owner)).json()
  assert.deepEqual(view.workspaces.map((w: { label: string }) => w.label), ['A team', 'My workspace'])
  assert.equal((await send('/admin/workspaces/order', { ids: ['default', 'w-2'] }, owner)).statusCode, 200)
})
