// Run after npm run build on an isolated test host. No host signing bridge required.
import { chromium } from 'playwright-core'
import { service } from '../server/service.ts'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { envelope } from '../server/store.ts'
import assert from 'node:assert/strict'
const dir = mkdtempSync(join(tmpdir(), 'approval-browser-'))
const probe = createServer()
probe.listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = probe.address().port
await new Promise((resolve) => probe.close(resolve))
const origin = 'http://localhost:' + port
const api = service(dir, origin)
let web, browser, db
try {
  await api.listen({ host: '127.0.0.1', port: Number(process.env.OPENPASSWORD_PORT || 4141) })
  web = spawn(process.execPath, ['--import', 'tsx', 'server/console.ts'], {
    env: { ...process.env, NODE_ENV: 'production', OPENPASSWORD_WEB_PORT: String(port) },
    stdio: 'inherit',
  })
  let ready = false
  for (let i = 0; i < 300; i++) {
    assert.equal(web.exitCode, null)
    if (
      await fetch(origin + '/api/health').then(
        (r) => r.ok,
        () => false,
      )
    ) {
      ready = true
      break
    }
    await sleep(100)
  }
  assert.ok(ready)
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    args:
      process.env.OPENPASSWORD_BROWSER_SINGLE_PROCESS === '1'
        ? ['--single-process', '--no-zygote', '--disable-gpu']
        : [],
  })
  const page = await browser.newPage()
  page.setDefaultTimeout(15000)
  const post = (path, data) => page.request.post(origin + '/api/admin/' + path, { data })
  assert.ok(
    (await post('login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') })).ok(),
  )
  const seed = await post('items', { title: 'zzz login', username: 'demo', value: 'fixture' })
  assert.ok(seed.ok())
  db = new DatabaseSync(join(dir, 'vault.sqlite'))
  const { tenant } = db.prepare('SELECT tenant FROM items WHERE id=?').get((await seed.json()).id)
  const { seal } = envelope(
    Buffer.from(readFileSync(join(dir, 'master.key'), 'utf8').trim(), 'hex'),
  )
  const insert = db.prepare('INSERT INTO items VALUES(?,?,?,?,?,?)')
  for (let n = 0; n < 50; n++) {
    const id = 'sample' + n
    insert.run(id, tenant, 'A' + n, '', seal('fixture', id), Date.now())
  }
  db.prepare(
    "INSERT INTO secret_access(id,tenant,host,agent,key,name,purpose,hours,state,created) VALUES('pending',?,'host','agent','key','demo','test',1,'waiting',?)",
  ).run(tenant, Date.now())
  db.exec("INSERT INTO secret_logins VALUES('pending')")
  db.prepare('INSERT INTO item_meta(item,category) VALUES(?,?)').run(
    (await seed.json()).id,
    'database',
  )
  const hits = new Set()
  page.on('response', (r) => {
    if (r.status() === 304 && r.url().includes('/admin/secret-access?'))
      hits.add(new URL(r.url()).searchParams.get('view'))
  })
  await page.goto(origin + '/approvals')
  const select = page.getByLabel('Login item')
  assert.ok(await select.locator('option', { hasText: 'A0 ·' }).isDisabled())
  await page.getByText('Next items', { exact: true }).click()
  const login = select.locator('option', { hasText: 'zzz login' })
  await login.waitFor({ state: 'attached' })
  await page.getByText('Previous items', { exact: true }).click()
  await page.getByRole('combobox', { name: 'Category' }).selectOption('database')
  await login.waitFor({ state: 'attached' })
  assert.equal(await select.locator('option').count(), 2)
  await page.getByLabel('Find by title').fill('zzz')
  await select.selectOption(await login.getAttribute('value'))
  for (let i = 0; i < 100 && hits.size < 2; i++) await sleep(100)
  assert.deepEqual(hits, new Set(['queue', 'items']))
  assert.ok(await select.inputValue())
  db.exec(
    "INSERT INTO item_versions SELECT id,1,title,username,envelope,'test',1 FROM items WHERE title='zzz login'",
  )
  await page.getByText('Item changed. Choose it again before approving.').waitFor()
  assert.equal(await select.inputValue(), '')
  console.log(
    'PASS: disabled login, pagination, sparse category, prefix, queue and picker 304, stale selection cleared',
  )
} finally {
  await browser?.close()
  web?.kill()
  db?.close()
  await api.close()
  rmSync(dir, { recursive: true, force: true })
}
