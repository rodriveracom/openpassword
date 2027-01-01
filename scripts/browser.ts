import { cliFailure, tail } from './cli-diagnostics.ts'
import { companyDemo, capture } from './company-demo.ts'
import { checkBundles } from './bundle-check.ts'
import { checkWorkspaceSwitch } from './workspace-check.ts'
import { checkShortcuts } from './shortcut-check.ts'
import { checkPinnedRequests } from './pinned-check.ts'
import { checkLoginApproval } from './login-check.ts'
import {
  captureBoth,
  captureElement,
  checkDialog,
  checkGoogleSetup,
  checkScreen,
  checkWorkspace,
} from './first-run-check.ts'
import { newVaultKey, encryptPrivate, importVaultKey } from '../app/private-crypto.ts'
import { chromium, type Page } from 'playwright-core'
import { createServer as createTlsServer } from 'node:https'
import { createHash } from 'node:crypto'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { service } from '../server/service.ts'
import { hostCommands } from '../app/host-commands.ts'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { checkSearch } from './search-check.ts'
import { checkRestart } from './restart-check.ts'
const demo = process.argv.includes('--company')
const dir = mkdtempSync(join(tmpdir(), 'openpassword-browser-'))
const probe = createServer()
probe.listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = (probe.address() as { port: number }).port
// The value shown in the CopyableValue box right after the paragraph that introduces it.
const copyableAfter = (p: Page, text: string) =>
  p
    .locator('p', { hasText: text })
    .locator('xpath=following-sibling::div[@class="copyable"][1]/code')
    .innerText()
await new Promise<void>((ok) => probe.close(() => ok()))
const origin = 'http://localhost:' + port
const broker = service(dir, origin)
try {
  await broker.listen({ host: '127.0.0.1', port: Number(process.env.OPENPASSWORD_PORT || 4141) })
  const web = spawn(process.execPath, ['--import', 'tsx', 'server/console.ts'], {
    stdio: 'ignore',
    env: { ...process.env, NODE_ENV: 'production', OPENPASSWORD_WEB_PORT: String(port) },
  })
  try {
    let ready = false
    // A minute: a busy gate host can take longer than ten seconds to start the console.
    for (let i = 0; i < 600; i++) {
      try {
        if ((await fetch(origin + '/api/health')).ok) {
          ready = true
          break
        }
      } catch {}
      await delay(100)
    }
    assert.ok(ready, 'Production console did not reach its isolated broker')
    const browser = await chromium.launch({
      headless: !(demo && process.env.OPENPASSWORD_DEMO_LIVE === '1'),
      executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
      args:
        process.env.OPENPASSWORD_BROWSER_SINGLE_PROCESS === '1'
          ? ['--no-sandbox', '--single-process', '--no-zygote', '--disable-gpu']
          : [],
    })
    async function exerciseConsole() {
      // The application callback below uses a throwaway self-signed certificate.
      const p = await browser.newPage({ ignoreHTTPSErrors: true })
      await p.goto(origin)
      const cli = (command: string, input = '') =>
        new Promise<string>((resolve, reject) => {
          const child = execFile(
            process.execPath,
            ['public/openpassword-cli.cjs', ...command.split(' ')],
            {
              env: {
                ...process.env,
                HOME: dir,
                OPENPASSWORD_HOME: dir,
                OPENPASSWORD_BROKER: origin,
              },
            },
            (err, stdout, stderr) =>
              err ? reject(cliFailure(err, stderr)) : resolve(stdout.trim()),
          )
          child.stdin!.end(input)
        })
      if (demo) {
        await p.setViewportSize({ width: 1280, height: 800 })
        await capture(p, '01-operator')
      }
      if (!demo) {
        await checkGoogleSetup(p, origin)
        await p.getByLabel('Setup code', { exact: true }).waitFor()
        await checkScreen(p, 'first-run-code', true)
      }
      await p.getByLabel('Setup code', { exact: true }).fill(await cli('setup-code'))
      await p.getByRole('button', { name: 'Continue', exact: true }).click()
      if (!demo) await checkScreen(p, 'first-run-account')
      await p.getByLabel('Username').fill('operator')
      await p.getByLabel('Choose a password').fill('browser-only-fixture')
      await p.getByRole('button', { name: 'Create account' }).click()
      // A new owner lands on the activity page.
      await p.getByRole('heading', { name: 'Activity', exact: true }).waitFor()
      assert.equal(new URL(p.url()).pathname, '/activity')
      // The theme picker repaints the page, and the script it relies on is named for this release.
      assert.match((await p.locator('script[src^="/appearance.js"]').getAttribute('src'))!, /\?v=\d+\.\d+\.\d+$/)
      for (const [choice, paint] of [['dark', 'rgb(24, 23, 21)'], ['light', 'rgb(239, 236, 228)']]) {
        await p.getByRole('combobox', { name: 'Appearance' }).first().selectOption(choice)
        assert.equal(await p.evaluate(() => getComputedStyle(document.body).backgroundColor), paint, choice)
      }
      await p.getByRole('combobox', { name: 'Appearance' }).first().selectOption('system')
      console.log('Light and Dark each repainted the page.')
      // The activity stream arrives as it is written through the console's proxy, neither held back nor compressed.
      const streamed = await p.evaluate(async () => {
        const abort = new AbortController(),
          timer = setTimeout(() => abort.abort(), 5000)
        const reader = (await fetch('/api/activity/stream', { signal: abort.signal })).body!.getReader()
        let text = ''
        while (!text.includes('event: snapshot')) text += new TextDecoder().decode((await reader.read()).value)
        clearTimeout(timer)
        abort.abort()
        return text
      })
      assert.match(streamed, /event: hello[\s\S]+event: snapshot/)
      console.log('The activity stream reached the page as it was written.')
      if (!demo) await checkSearch(p, origin)
      if (!demo) await checkRestart(p, origin)
      if (demo) {
        // The company demo tells the shared-vault story, which starts on the team page.
        await p.goto(origin + '/settings/team')
        await p.getByRole('heading', { name: 'Team', exact: true }).waitFor()
        return companyDemo(p, browser, origin)
      }
      const contract = await p.request.get(origin + '/v1/openapi.json')
      assert.equal(contract.status(), 200)
      assert.equal((await contract.json()).openapi, '3.1.0')
      const pair = await p.request.post(origin + '/v1/device/authorizations', {
        headers: { 'OpenPassword-Protocol-Version': '1' },
        data: { device_name: 'remote client' },
      })
      assert.equal(pair.status(), 200)
      assert.equal((await pair.json()).verification_url, origin + '/device')
      await p.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Settings', exact: true }).click()
      await p.getByRole('heading', { name: 'Sign-in options' }).waitFor()
      await checkWorkspace(p)
      await p.goto(origin + '/login')
      await p.waitForURL(origin + '/activity')
      await p.goto(origin + '/settings')
      await p.getByText('Google · Not set up').click()
      assert.equal(
        await p
          .locator('details[open]')
          .locator('p', { hasText: 'callback address box' })
          .locator('xpath=following-sibling::div[@class="copyable"][1]/code')
          .innerText(),
        origin + '/api/auth/google/callback',
      )
      await p.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Vault', exact: true }).click()
      await p.getByRole('button', { name: 'New item' }).click()
      await checkDialog(p, /^Provider account/, 'add-account')
      await p.getByRole('button', { name: 'New item' }).click()
      await p.getByRole('button', { name: /^Provider account/ }).click()
      await p.getByRole('dialog').locator('select').first().selectOption('github_read')
      await p.getByRole('radio', { name: /^Me/ }).check()
      await p.getByRole('button', { name: 'In 7 days', exact: true }).click()
      assert.ok(await p.getByLabel('Expires, UTC').inputValue())
      await p.getByLabel('Account name').fill('Engineering')
      await p.getByLabel('Account email or ID').fill('demo@example.com')
      await p.getByLabel('Key or password from the service').fill('synthetic-browser-only')
      await p.getByRole('button', { name: 'Save connection' }).click()
      await p.getByText('Engineering', { exact: true }).waitFor()
      // Before any passkey: a second workspace shows nothing of this one, and the switcher follows the owner's order.
      await checkWorkspaceSwitch(p, origin, 'Engineering')
      const back = p.url()
      await checkShortcuts(p, origin)
      await p.goto(back)
      await p.getByRole('link', { name: /^Engineering/ }).click()
      await p.getByRole('button', { name: 'Edit label' }).click()
      const labelForm = p.getByRole('dialog', { name: 'Edit connection label' })
      assert.equal(await labelForm.getByLabel('Connection label').inputValue(), 'Engineering')
      await labelForm.getByLabel('Connection label').fill('Engineering reference')
      await captureBoth(p, 'edit-connection-label', false)
      await labelForm.getByRole('button', { name: 'Save label' }).click()
      await p.getByRole('heading', { name: 'Engineering reference', exact: true }).waitFor()
      await p.getByRole('button', { name: 'Edit label' }).click()
      const field = labelForm.getByLabel('Connection label')
      const maxLabel = 'x'.repeat(199) + '😀'
      await field.clear()
      await p.keyboard.insertText(maxLabel + 'x')
      assert.equal(await field.inputValue(), maxLabel + 'x')
      assert.ok(await field.evaluate((input: HTMLInputElement) => input.validity.customError))
      await field.clear()
      await p.keyboard.insertText(maxLabel)
      assert.equal(await field.inputValue(), maxLabel)
      assert.ok(await field.evaluate((input: HTMLInputElement) => input.validity.valid))
      await labelForm.getByRole('button', { name: 'Save label' }).click()
      await p.getByRole('heading', { name: maxLabel, exact: true }).waitFor()
      await p.reload()
      await p.getByRole('heading', { name: maxLabel, exact: true }).waitFor()
      await p.getByRole('button', { name: 'Edit access' }).click()
      await p.getByRole('radio', { name: /Whole organization/ }).check()
      await p.getByRole('button', { name: 'Save changes' }).click()
      await p.locator('.facts').getByText('Whole organization').waitFor()
      await p.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Agents & Access', exact: true }).click()
      await checkDialog(p, 'Give access', 'give-access')
      await p.getByRole('button', { name: 'Give access' }).click()
      await p.getByLabel('Agent name').fill('Test device')
      // Nothing ticked yet: the disabled submit says what it waits for.
      await p.getByText('Tick at least one thing it may do above to give access.').waitFor()
      await p.locator('input[value="github.user.get"]').check()
      assert.equal(await p.getByText('Tick at least one thing it may do above').count(), 0)
      await p.getByRole('dialog').getByRole('button', { name: 'Give access' }).click()
      await p.getByText('Agent credentials', { exact: true }).waitFor()
      const ticket = await p.getByRole('dialog').locator('pre').last().innerText()
      const enrolled = JSON.parse(await cli('connect', ticket + '\n'))
      assert.deepEqual(JSON.parse(await cli('whoami')), enrolled)
      await p.getByRole('button', { name: 'Close dialog' }).click()
      assert.equal((await p.request.get(origin + '/openpassword-cli.cjs')).status(), 200)
      const challenge = await pair.json()
      await p.getByRole('button', { name: 'Give access' }).click()
      await p.getByLabel('Agent name').fill('Remote Codex')
      await p.getByLabel('Pairing code the agent showed').fill(challenge.user_code)
      await p.locator('input[value="github.user.get"]').check()
      await p.getByRole('dialog').getByRole('button', { name: 'Give access' }).click()
      const headers = { 'OpenPassword-Protocol-Version': '1' }
      await p.getByRole('dialog').waitFor({ state: 'hidden' })
      const redeemed = await p.request.post(origin + '/v1/device/token', {
        headers,
        data: { device_code: challenge.device_code },
      })
      assert.equal(redeemed.status(), 200)
      const token = await redeemed.json()
      const capabilities = await p.request.get(origin + '/v1/capabilities', {
        headers: { ...headers, Authorization: 'Bearer ' + token.access_token },
      })
      assert.equal(capabilities.status(), 200)
      assert.match(await capabilities.text(), /github.user.get/)
      await p.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: /^Activity/ }).click()
      await p.getByText('Live', { exact: true }).waitFor()
      assert.equal(new URL(p.url()).pathname, '/activity')
      await p.request.delete(origin + '/api/admin/grants/' + token.device_id)
      await p.locator('article strong').getByText('Access revoked', { exact: true }).waitFor()
      // The row names the agent access it is about and links to it, rather than showing its ID.
      const revoked = p.locator('article').filter({ hasText: 'Access revoked' }).first()
      const named = revoked.getByRole('link', { name: 'Remote Codex', exact: true })
      await named.waitFor()
      assert.equal(await named.getAttribute('href'), '/agents')
      assert.equal(await revoked.getByText(token.device_id).count(), 0)
      await p.reload()
      await p.locator('article strong').getByText('Access revoked', { exact: true }).waitFor()
      await p.getByRole('navigation', { name: 'Activity sections' }).getByRole('link', { name: 'Usage', exact: true }).click()
      await p.getByText('No brokered API requests in this period.').waitFor()
      await p.getByLabel('Group by').selectOption('agent')
      // Back is the page before Usage in the Activity space; forward returns to Usage.
      await p.goBack()
      await p.getByRole('link', { name: 'Usage', exact: true }).waitFor()
      assert.notEqual(await p.getByRole('link', { name: 'Usage', exact: true }).getAttribute('aria-current'), 'page')
      await p.goForward()
      await p.getByLabel('Group by').waitFor()
      await p.setViewportSize({ width: 390, height: 844 })
      await p.getByRole('button', { name: 'Menu', exact: true }).click()
      await p.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Vault', exact: true }).click()
      await p.getByRole('button', { name: 'New item' }).click()
      await p.getByRole('button', { name: /^Provider account/ }).click()
      await p.getByRole('dialog').locator('select').first().selectOption('notion')
      await p.getByText('What agents can do with it').click()
      await p.getByRole('dialog').getByText('notion.pages.get').waitFor()
      // Choosing a service counts as typing, so closing asks first.
      await p.evaluate(() => (window.confirm = () => true))
      await p.getByRole('button', { name: 'Close dialog' }).click()
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      const source = await p.request.get(origin + '/openpassword-source.tar.gz')
      assert.equal(source.status(), 200)
      assert.equal((await source.body()).subarray(0, 2).toString('hex'), '1f8b')
      if (!(await p.getByRole('button', { name: 'Lock workspace' }).isVisible()))
        await p.getByRole('button', { name: 'Menu', exact: true }).click()
      await p.getByRole('button', { name: 'Lock workspace' }).click()
      await p.getByRole('heading', { name: 'Sign in to OpenPassword' }).waitFor()
      await checkScreen(p, 'sign-in')
      // A returning owner signing in on / lands on the activity page.
      await p.goto(origin + '/')
      await p.getByRole('heading', { name: 'Sign in to OpenPassword' }).waitFor()
      await p.getByLabel('Username').fill('operator')
      await p.getByLabel('Password', { exact: true }).fill('browser-only-fixture')
      await p.getByRole('button', { name: 'Sign in', exact: true }).click()
      await p.getByRole('button', { name: 'Menu', exact: true }).waitFor()
      await p.getByRole('heading', { name: 'Activity', exact: true }).waitFor()
      assert.equal(new URL(p.url()).pathname, '/activity')
      // A query on / goes along.
      await p.goto(origin + '/?from=browser-check')
      await p.waitForURL(origin + '/activity?from=browser-check')
      await p.setViewportSize({ width: 1280, height: 900 })
      await p.goto(origin + '/settings/security')
      let recovery: string
      const legacy = process.env.OPENPASSWORD_TEST_LEGACY === '1'
      if (legacy) {
        recovery = newVaultKey()
        const api = origin + '/api/profile/vault'
        const { tenant, profile } = await (await p.request.get(api)).json()
        const check = await encryptPrivate(
          await importVaultKey(recovery),
          JSON.stringify(['OpenPassword.private.v1', tenant, profile, 'unlock']),
          'OpenPassword private vault',
        )
        assert.equal(
          (await p.request.post(api, { headers: { origin }, data: { check } })).status(),
          200,
        )
        await p.reload()
      } else {
        await p.getByRole('button', { name: 'Create my private vault' }).click()
        recovery = await copyableAfter(p, 'Save this private vault key')
        await p.getByLabel('Confirm your saved key').fill(recovery)
        await p.getByLabel('Vault passphrase').fill('synthetic browser passphrase')
        await p.getByRole('button', { name: 'Unlock private vault' }).click()
        await p.getByRole('button', { name: 'Lock private vault', exact: true }).waitFor()
      }
      // The key is held by the screen that unlocked it, so each load unlocks again with the bar.
      const bar = p.getByRole('form', { name: 'Unlock private items' })
      const unlock = async (key: string, passphrase = true) => {
        await bar.getByLabel('Private vault key', { exact: true }).fill(key)
        if (passphrase)
          await bar.getByLabel('Vault passphrase', { exact: true }).fill('synthetic browser passphrase')
        await bar.getByRole('button', { name: 'Unlock' }).click()
      }
      await p.goto(origin + '/vault/private-new')
      await unlock(recovery, !legacy)
      await p.getByLabel('Item name', { exact: true }).fill('Private synthetic credential')
      await p.getByLabel('Secret', { exact: true }).fill('synthetic-private-value')
      await p.getByRole('button', { name: 'Save private item' }).click()
      await p.getByRole('heading', { name: 'Private synthetic credential' }).waitFor()
      const itemPath = new URL(p.url()).pathname
      await p.getByRole('button', { name: 'Reveal' }).click()
      await p.getByText('synthetic-private-value', { exact: true }).waitFor()
      await p.getByRole('button', { name: 'Hide' }).click()
      await p.getByRole('button', { name: 'Edit item' }).click()
      await p.getByRole('button', { name: 'Save private item' }).click()
      await p.getByText('Private item saved').waitFor()
      await p.getByRole('button', { name: 'Delegate to gateway' }).click()
      await p.getByLabel('Provider', { exact: true }).selectOption('github_read')
      await p.getByLabel('Gateway connection name').fill('Delegated fixture')
      await p.getByLabel('Provider account identity').fill('synthetic-account')
      // The copy is made and the screen cannot be read again: it is not offered a second time, only reading it is.
      await p.route('**/api/admin/workspace?*', (route) =>
        route.fulfill({ status: 400, json: { detail: 'Refused for this check' } }),
      )
      await p.getByRole('button', { name: 'Authorize gateway copy' }).click()
      await p.getByText(/Gateway copy created/).waitFor()
      const again = p.getByRole('button', { name: 'Show the new copy' })
      await again.waitFor()
      assert.equal(await p.getByRole('button', { name: /Delegate to gateway|Authorize gateway copy/ }).count(), 0)
      await p.unroute('**/api/admin/workspace?*')
      await again.click()
      // The copy opens at once: the workspace was read again.
      await p.locator('.whoCanUse').getByRole('link', { name: 'Delegated fixture' }).click()
      await p.getByRole('heading', { name: 'Delegated fixture' }).waitFor()
      await p.goBack()
      await p.getByRole('button', { name: 'Reveal' }).waitFor()
      if (legacy) {
        await p.goto(origin + '/settings/security')
        await unlock(recovery, false)
        await p.getByRole('button', { name: 'Upgrade vault protection' }).click()
        recovery = await copyableAfter(p, 'New private vault key')
        await p.getByLabel('Confirm saved new key').fill(recovery)
        await p.getByLabel('New vault passphrase').fill('synthetic browser passphrase')
        await p.getByLabel('Confirm new passphrase').fill('synthetic browser passphrase')
        await p.getByRole('button', { name: 'Upgrade and lock vault' }).click()
        await p.getByLabel('Private vault key', { exact: true }).waitFor()
        await p.goto(origin + itemPath)
      } else {
        await p.getByRole('button', { name: 'Lock', exact: true }).click()
      }
      await unlock(recovery)
      await p.locator('.whoCanUse').getByRole('link', { name: 'Delegated fixture' }).waitFor()
      await p.getByRole('button', { name: 'Reveal' }).click()
      await p.getByText('synthetic-private-value', { exact: true }).waitFor()
      // The same item in the one vault: unlocked there, listed beside everything else, and gone again when locked.
      await p.goto(origin + '/vault')
      await unlock(recovery)
      await p.getByLabel('Vault', { exact: true }).selectOption('private')
      await p.getByRole('link', { name: /Private synthetic credential/ }).click()
      await p.getByRole('button', { name: 'Reveal' }).click()
      await p.getByText('synthetic-private-value', { exact: true }).waitFor()
      await p.getByRole('button', { name: 'Hide' }).click()
      await captureBoth(p, 'vault-private-item', false)
      await p.getByRole('button', { name: 'Lock', exact: true }).click()
      await p.getByText('Unlock your private vault to open this item.').waitFor()
      assert.equal(await p.getByRole('link', { name: /Private synthetic credential/ }).count(), 0)
      // A save whose directory refresh is still in flight when the vault locks leaves it locked.
      await p.goto(origin + '/vault')
      await unlock(recovery)
      await p.getByRole('link', { name: /Private synthetic credential/ }).click()
      await p.getByRole('button', { name: 'Edit item' }).click()
      let release!: () => void, refreshAsked!: () => void
      const held = new Promise<void>((done) => (release = done)),
        reached = new Promise<void>((done) => (refreshAsked = done))
      await p.route('**/api/profile/vault', async (route) => {
        if (route.request().method() === 'GET') {
          refreshAsked()
          await held
        }
        await route.continue()
      })
      await p.getByRole('button', { name: 'Save private item' }).click()
      await reached
      await p.getByRole('button', { name: 'Lock', exact: true }).click()
      const refreshed = p.waitForResponse((r) => r.url().endsWith('/api/profile/vault') && r.request().method() === 'GET')
      release()
      await (await refreshed).finished()
      // Long enough for the rows to be opened and drawn, were they going to be.
      await p.waitForTimeout(1000)
      await p.getByText('Unlock your private vault to open this item.').waitFor()
      assert.equal(await p.getByRole('button', { name: 'Lock', exact: true }).count(), 0)
      assert.equal(await p.getByRole('link', { name: /Private synthetic credential/ }).count(), 0)
      await p.unroute('**/api/profile/vault')
      // A tab hidden while an unlock is on its way stays locked, even once it is shown again.
      await p.goto(origin + '/vault')
      await bar.getByLabel('Private vault key', { exact: true }).waitFor()
      let answer!: () => void, waiting!: () => void
      const holding = new Promise<void>((done) => (answer = done)),
        under = new Promise<void>((done) => (waiting = done))
      await p.route('**/api/profile/vault', async (route) => {
        waiting()
        await holding
        await route.continue()
      })
      await unlock(recovery)
      await under
      await p.evaluate(() => {
        Object.defineProperty(document, 'hidden', { value: true, configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
        delete (document as { hidden?: boolean }).hidden
      })
      const read = p.waitForResponse((r) => r.url().endsWith('/api/profile/vault'))
      answer()
      await (await read).finished()
      await p.waitForTimeout(1000)
      await bar.getByRole('button', { name: 'Unlock' }).waitFor()
      assert.equal(await p.getByRole('button', { name: 'Lock', exact: true }).count(), 0)
      await p.unroute('**/api/profile/vault')
      const ownerCookies = await p.context().cookies()
      const member = await p.request.post(origin + '/api/admin/members', {
        data: { label: 'Jane', role: 'viewer' },
      })
      assert.equal(member.status(), 200)
      await p.request.post(origin + '/api/admin/login', {
        data: { token: (await member.json()).token },
      })
      const memberCookies = await p.context().cookies()
      await p.goto(origin + '/settings/security')
      await p.getByRole('button', { name: 'Create my private vault' }).click()
      const janeKey = await copyableAfter(p, 'Save this private vault key')
      // A value converted to the copy box, captured in both color schemes.
      await captureElement(
        p
          .locator('p', { hasText: 'Save this private vault key' })
          .locator('xpath=following-sibling::div[@class="copyable"][1]'),
        'copyable-vault-key',
      )
      await p.getByLabel('Confirm your saved key').fill(janeKey)
      await p.getByLabel('Vault passphrase', { exact: true }).fill('synthetic browser passphrase')
      await p.getByRole('button', { name: 'Unlock private vault' }).click()
      await p.getByText('Human read access', { exact: true }).click()
      await p.getByRole('button', { name: 'Show my recipient card' }).click()
      const card = await copyableAfter(p, 'Give this card to the owner')
      await p.context().addCookies(ownerCookies)
      await p.goto(origin + itemPath)
      await unlock(recovery)
      await p.getByText('Human read access', { exact: true }).click()
      await p.getByLabel('Verified recipient card', { exact: true }).fill(card)
      await p.getByRole('button', { name: 'Give read access' }).click()
      await p.getByText('Read access granted.').waitFor()
      await p.context().addCookies(memberCookies)
      await p.goto(origin + '/settings/security')
      await unlock(janeKey)
      await p.getByText('Human read access', { exact: true }).click()
      await p.getByRole('button', { name: 'List shared items' }).click()
      await p.getByRole('button', { name: 'Reveal shared item' }).click()
      await p
        .getByText('Private synthetic credential — synthetic-private-value', { exact: true })
        .waitFor()
      await p.context().addCookies(ownerCookies)
      await p.goto(origin + '/settings/security')
      await unlock(recovery)
      await p.getByText('Human read access', { exact: true }).click()
      await p.getByRole('button', { name: 'List shared items' }).click()
      await p.getByRole('button', { name: 'Revoke read access' }).click()
      await p.getByText('Future reads revoked.').waitFor()
      await p.goto(origin + itemPath)
      await unlock(recovery)
      await p.getByText('Human read access', { exact: true }).click()
      await p.getByText('Read groups', { exact: true }).click()
      await p.getByLabel('Group name', { exact: true }).fill('Review team')
      await p.getByLabel('Verified recipient cards, one per line').fill(card)
      await p.getByRole('button', { name: 'Save read group' }).click()
      await p
        .getByRole('button', { name: 'Share Private synthetic credential with Review team' })
        .click()
      await p.getByText('Read access granted to every group member.').waitFor()
      await p.getByRole('button', { name: 'Remove group and revoke its shares' }).click()
      await p.getByText('Group removed and future delivery revoked.').waitFor()
      await p.goto(origin + '/settings/security')
      await unlock(recovery)
      await p.getByText('Recovery and device unlock', { exact: true }).click()
      await p.getByLabel('Confirm saved vault key').fill(recovery)
      await p.getByLabel('Confirm vault passphrase').fill('synthetic browser passphrase')
      const download = p.waitForEvent('download')
      await p.getByRole('button', { name: 'Download recovery file' }).click()
      const kit = join(dir, 'synthetic-recovery.json')
      await (await download).saveAs(kit)
      const code = await copyableAfter(p, 'Save this recovery code separately')
      await p.goto(origin + itemPath)
      await p.getByText('Other ways to unlock', { exact: true }).click()
      await p.getByLabel('Recovery file', { exact: true }).setInputFiles(kit)
      await p.getByLabel('Offline recovery code').fill(code)
      await p.getByRole('button', { name: 'Unlock with recovery kit' }).click()
      await p.getByRole('heading', { name: 'Private synthetic credential' }).waitFor()
      // Loaded before the authenticator exists, so the passkey offer does not cover the page.
      await p.goto(origin + '/settings/security')
      await unlock(recovery)
      const cdp = await p.context().newCDPSession(p)
      await cdp.send('WebAuthn.enable')
      await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          ctap2Version: 'ctap2_1',
          hasPrf: true,
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      })
      await p.getByText('Recovery and device unlock', { exact: true }).click()
      await p.getByLabel('Confirm saved vault key').fill(recovery)
      await p.getByLabel('Confirm vault passphrase').fill('synthetic browser passphrase')
      await p.getByLabel('Device name').fill('Synthetic device')
      await p.getByRole('button', { name: 'Enable 30-day device unlock' }).click()
      await p.getByText('Authenticator enabled on this browser for 30 days.').waitFor()
      await p.getByRole('button', { name: 'Lock private vault', exact: true }).click()
      await p.getByText('Other ways to unlock', { exact: true }).click()
      await p.getByRole('button', { name: 'Unlock with enrolled authenticator' }).click()
      await p.getByText('Recovery and device unlock', { exact: true }).click()
      await p.getByRole('button', { name: 'Manage enrolled devices' }).click()
      await p.getByRole('button', { name: 'Revoke device' }).click()
      await p.getByText('Device revoked for future online unlocks.').waitFor()
      await p.getByRole('button', { name: 'Lock private vault', exact: true }).click()
      await p.getByText('Other ways to unlock', { exact: true }).click()
      await p.getByRole('button', { name: 'Unlock with enrolled authenticator' }).click()
      await p.getByText(/Could not verify unlock material/).waitFor()
      await p.goto(origin + '/settings/security')
      // An authenticator now exists and the owner has no passkey: the offer appears, and can wait.
      const offer = p.getByRole('dialog', { name: 'Passkey' })
      await offer.getByRole('button', { name: 'Set up a passkey' }).waitFor()
      await captureBoth(p, 'fingerprint-offer', false)
      await offer.getByRole('button', { name: 'Not now' }).click()
      await p.goto(origin + '/settings/computers')
      await p.getByLabel('Computer name').fill('Synthetic build host')
      await p.getByRole('button', { name: 'Create connection code' }).click()
      // The connection code's own panel: the page around it also shows the sign-in callback addresses in copy boxes.
      const ticketArea = p.locator('section.connectionCode')
      const hostTicket = await ticketArea.locator('code.setupCommand').innerText()
      // The commands and the code each sit in their own box with a Copy button; hiding the code is not final. The
      // commands run as they stand: the installer checked against its served digest, the command installed pinned to
      // its own, this broker filled in, the bridge socket set, and the bridge started (SOW 01, 3; install option C).
      const brokerOrigin = new URL(p.url()).origin
      const served = async (path: string) => (await (await p.request.get(brokerOrigin + path)).text()).trim()
      const digests = { installer: await served('/update-client.sha256'), cli: await served('/openpassword-cli.sha256') }
      assert.match(digests.installer, /^[0-9a-f]{64}$/)
      assert.match(digests.cli, /^[0-9a-f]{64}$/)
      // The served installer is the one its digest names.
      assert.equal(
        createHash('sha256')
          .update(await (await p.request.get(brokerOrigin + '/update-client.sh')).body())
          .digest('hex'),
        digests.installer,
      )
      assert.equal(await ticketArea.locator('pre.setupCommand').innerText(), hostCommands(brokerOrigin, digests))
      // Both digests are shown. This server runs from a checkout, not a packaged release, so no release page is linked
      // (one that does not exist would be a dead link) and the caption says the digests are only this server's claim.
      const version = (await (await p.request.get(origin + '/api/admin/workspace')).json()).version
      assert.equal(await ticketArea.locator('.cliDigest code.installerDigest').innerText(), digests.installer)
      assert.equal(await ticketArea.locator('.cliDigest code.commandDigest').innerText(), digests.cli)
      assert.equal(await ticketArea.getByRole('link', { name: 'v' + version + ' release page' }).count(), 0)
      await ticketArea.locator('.cliDigest .unpackaged').getByText(/source checkout, not a packaged release/).waitFor()
      assert.equal((await p.request.get(brokerOrigin + '/update-client.sh')).status(), 200)
      await ticketArea.getByRole('button', { name: 'Copy commands' }).waitFor()
      await ticketArea.getByRole('button', { name: 'Copy code' }).waitFor()
      await ticketArea.getByText(/cannot be shown again: remove the computer/).waitFor()
      // Nothing overlaps the code at the narrowest and a wide width (usability rule 2).
      for (const width of [320, 1440]) {
        await p.setViewportSize({ width, height: 900 })
        const codeBox = await ticketArea.locator('code.setupCommand').boundingBox(),
          copyBox = await ticketArea.getByRole('button', { name: 'Copy code' }).boundingBox()
        assert.ok(
          codeBox && copyBox && copyBox.y >= codeBox.y + codeBox.height,
          'the code runs into its buttons at ' + width,
        )
        assert.ok(codeBox.x + codeBox.width <= width, 'the code is cut off at ' + width)
        // The whole Computers panel, down past the code, not only what fits in the window.
        await captureElement(
          p.getByRole('heading', { name: 'Computers', exact: true }).locator('xpath=..'),
          'connection-code-' + width,
        )
      }
      await p.setViewportSize({ width: 1280, height: 900 })
      // Copy confirms; without the Clipboard API the button says so, and the code can still be selected by keyboard.
      await p.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin: new URL(p.url()).origin,
      })
      await ticketArea.getByRole('button', { name: 'Copy code' }).click()
      await ticketArea.getByRole('button', { name: 'Copied' }).waitFor()
      assert.equal(await p.evaluate(() => navigator.clipboard.readText()), hostTicket)
      // A string, not a function: tsx keeps function names with an `__name` helper the page does not have, and a getter
      // written as `get: () => ...` is named.
      await p.evaluate(
        "Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined, configurable: true })",
      )
      await ticketArea.getByRole('button', { name: 'Copy commands' }).click()
      await ticketArea.getByRole('button', { name: 'Copy did not work: select it' }).waitFor()
      await ticketArea.locator('code.setupCommand').focus()
      assert.equal(await p.evaluate(() => String(window.getSelection())), hostTicket)
      await ticketArea.getByRole('button', { name: 'Hide code' }).click()
      assert.equal(await p.getByText(hostTicket).count(), 0)
      await p.getByRole('button', { name: 'Show code' }).click()
      assert.equal(await ticketArea.locator('code.setupCommand').innerText(), hostTicket)
      assert.match(await cli('host connect', hostTicket + '\n'), /Computer connected/)
      // No reload: the panel looks again while its code waits, and says so once the computer is connected.
      await p
        .getByRole('status')
        .filter({ hasText: 'Synthetic build host is connected.' })
        .waitFor({ timeout: 10000 })
      await p
        .locator('article')
        .filter({ hasText: 'Synthetic build host' })
        .getByText('Connected', { exact: true })
        .waitFor()
      await captureBoth(p, 'computer-connected', false)
      // A real application callback on another origin, registered before step-up is required.
      const keyFile = join(dir, 'callback.key'),
        certFile = join(dir, 'callback.crt')
      execFileSync(
        'openssl',
        [
          ...'req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost'.split(' '),
          '-keyout',
          keyFile,
          '-out',
          certFile,
        ],
        { stdio: 'ignore' },
      )
      const answers: URL[] = []
      const application = createTlsServer(
        { key: readFileSync(keyFile), cert: readFileSync(certFile) },
        (req, res) => {
          const url = new URL(String(req.url), 'https://localhost')
          if (url.pathname === '/callback') answers.push(url)
          res.end('Signed in to the synthetic application')
        },
      )
      application.listen(0, '127.0.0.1')
      await once(application, 'listening')
      // It must not keep the script alive if a later step fails.
      application.unref()
      const callback =
        'https://localhost:' + (application.address() as { port: number }).port + '/callback'
      const registered = await p.request.post(origin + '/api/admin/apps', {
        headers: { origin },
        data: { label: 'Synthetic application', callback, audience: 'app.example.com', days: 1 },
      })
      assert.equal(registered.status(), 200)
      const { id: applicationId } = await registered.json()
      const activated = await p.request.post(origin + '/api/admin/apps/' + applicationId, {
        headers: { origin },
        data: { active: true },
      })
      assert.equal(activated.status(), 200)
      await p.goto(origin + '/settings/applications')
      const appList = p.getByRole('heading', { name: 'Identity applications' }).last().locator('..')
      const applicationRow = appList.locator('article').filter({ hasText: 'Synthetic application' })
      const details = applicationRow.getByRole('button', { name: 'View details' })
      await details.click()
      const fields = p.locator('.application-details-fields')
      await fields.getByText(callback, { exact: true }).waitFor()
      await fields.getByText('Active', { exact: true }).waitFor()
      assert.equal(await fields.getByText(applicationId, { exact: true }).count(), 1)
      assert.equal(await fields.getByText('app.example.com', { exact: true }).count(), 1)
      await fields.scrollIntoViewIfNeeded()
      await captureBoth(p, 'application-details', false)
      await applicationRow.getByRole('button', { name: 'Hide details' }).click()
      assert.equal(await fields.count(), 0)
      // One click, no name and no password.
      await p.goto(origin + '/settings/security')
      await p.getByRole('button', { name: 'Set up a passkey' }).click()
      await p.getByRole('button', { name: /^Remove passkey on / }).waitFor()
      await captureBoth(p, 'how-you-sign-in')
      const blocked = await p.request.post(origin + '/api/admin/hosts', {
        data: { label: 'Unapproved host' },
      })
      assert.equal(blocked.status(), 428)
      const proof = await p.evaluate(
        async ({ id, options }) => {
          const pk = PublicKeyCredential as typeof PublicKeyCredential & {
            parseRequestOptionsFromJSON(x: unknown): PublicKeyCredentialRequestOptions
          }
          const credential = (await navigator.credentials.get({
            publicKey: pk.parseRequestOptionsFromJSON(options),
          })) as PublicKeyCredential & { toJSON(): unknown }
          const result = await fetch('/api/profile/passkeys/approve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, response: credential.toJSON() }),
          })
          return (await result.json()).proof
        },
        (await blocked.json()).approval,
      )
      assert.equal(typeof proof, 'string')
      for (const label of ['Modified host', 'Unapproved host']) {
        assert.equal(
          (
            await p.request.post(origin + '/api/admin/hosts', {
              data: { label },
              headers: { 'OpenPassword-Approval': proof },
            })
          ).status(),
          403,
        )
      }
      await p.goto(origin + '/settings/computers')
      await p.getByLabel('Computer name').fill('Passkey approved host')
      await p.getByRole('button', { name: 'Create connection code' }).click()
      await p.getByRole('button', { name: 'Hide code' }).waitFor()
      await p.request.post(origin + '/api/admin/logout', { data: {} })
      await p.goto(origin)
      await p.getByRole('button', { name: 'Sign in with passkey' }).waitFor()
      await checkScreen(p, 'sign-in-fingerprint')
      await p.getByRole('button', { name: 'Sign in with passkey' }).click()
      await p.getByRole('button', { name: 'Lock workspace' }).waitFor()
      // The host connected above asks for several grants; one page, and the passkey set up above approves them.
      await checkBundles(p, origin, dir)
      // A computer connects with nothing typed (release-056): it prints a link, code and key fingerprint; the owner
      // opens the link, sees the same code, and approves with the passkey set up above. The CLI then says so.
      const asking = spawn(process.execPath, ['public/openpassword-cli.cjs', 'host', 'connect'], {
        env: {
          ...process.env,
          HOME: dir,
          OPENPASSWORD_BROKER: origin,
          OPENPASSWORD_HOST_HOME: join(dir, 'asking-host'),
          OPENPASSWORD_HOST_LABEL: 'Synthetic asking host',
        },
      })
      let asked = '',
        askedOut = ''
      asking.stderr!.on('data', (part) => (asked = tail(asked,part)))
      asking.stdout!.on('data', (part) => (askedOut += part))
      const askingDone = once(asking, 'close')
      asking.stdin!.end('\n')
      for (let i = 0; i < 100 && !/Key fingerprint: .+\n/.test(asked); i++) await delay(100)
      const approveLink = asked.match(/(https?:\/\/\S+\/computers\/approve\/\S+)/)?.[1]
      const askedCode = asked.match(/Code: (\S+)/)?.[1]
      assert.ok(approveLink && askedCode, 'host connect printed no link: ' + asked)
      await p.goto(approveLink)
      await p.getByRole('heading', { name: 'Connect a computer' }).waitFor()
      assert.equal(await p.locator('dd code').first().innerText(), askedCode)
      // The page says to approve only a computer the owner is connecting themselves, so a link sent by someone else is
      // refused, and the fingerprint it shows is the one the terminal computed from its own key.
      await p.getByText(/Approve only a computer you are connecting yourself/).waitFor()
      assert.equal(await p.locator('dd code').nth(1).innerText(), asked.match(/Key fingerprint: (.+)\n/)?.[1])
      await captureBoth(p, 'connect-computer-approve')
      await p.getByRole('button', { name: 'Connect Synthetic asking host' }).click()
      await p
        .getByRole('status')
        .filter({ hasText: 'Synthetic asking host is connected.' })
        .waitFor()
      assert.equal((await askingDone)[0], 0, asked)
      assert.match(askedOut, /Computer connected: /)
      // The same computer's agent asks for access while /activity is open: pinned, counted and preselected.
      await checkPinnedRequests(p, origin, dir)
      // The same computer asks for a login, approved on a page that says the username goes too.
      await checkLoginApproval(p, origin, dir)
      // Consent in a real browser: passkey approval, form post, and the redirect to the other origin.
      const verifier = 'v'.repeat(43),
        state = 's'.repeat(43)
      await p.goto(
        origin +
          '/delegate?' +
          new URLSearchParams({
            application_id: applicationId,
            redirect_uri: callback,
            state,
            code_challenge_method: 'S256',
            classes: '',
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          }),
      )
      await p.getByRole('heading', { name: 'Sign in to Synthetic application?' }).waitFor()
      await p.getByRole('button', { name: 'Confirm sign-in' }).click()
      await p.waitForURL((url) => url.href.startsWith(callback + '?'))
      await p.getByText('Signed in to the synthetic application').waitFor()
      assert.equal(answers.length, 1)
      assert.equal(answers[0].searchParams.get('state'), state)
      // The application's server redeems the code: no cookie and no Origin, unlike the page's requests.
      const exchange = await fetch(origin + '/delegate/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          application_id: applicationId,
          redirect_uri: callback,
          code: answers[0].searchParams.get('code'),
          code_verifier: verifier,
        }),
      })
      assert.equal(exchange.status, 200)
      application.closeAllConnections()
      application.close()
      console.log(
        'App sign-in consent reached the callback on another origin and the code was redeemed.',
      )
      console.log(
        'Recovery kit, passkey registration, approval challenge, authenticator-approved host and passwordless login passed.',
      )
      console.log(
        'Desktop login, sealed credential enrollment, scope selection, grant issuance, mobile search and details, source download, logout, private vault recovery and delegation, and host enrollment passed.',
      )
    }
    try {
      await exerciseConsole()
    } finally {
      await browser.close()
    }
  } finally {
    web.kill('SIGTERM')
  }
} finally {
  await broker.close()
  rmSync(dir, { recursive: true, force: true })
}
