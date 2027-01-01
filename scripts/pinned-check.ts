import { bridgeReady, cliFailure, diagnostic, tail } from './cli-diagnostics.ts'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Page } from 'playwright-core'
import { captureBoth } from './first-run-check.ts'

// `home` holds the identity of a host that is already enrolled at `origin` and the broker's data, and `page` is signed
// in as its owner. An agent on that computer asks for access while the activity feed is still connecting: the request
// appears on /approvals within five seconds without a reload, the Approvals tab counts it, and Give access opens
// with that request chosen. A second agent asks while another page is open: the Approvals badge there counts it within
// five seconds. A key the computer deposits is listed with them, with its fingerprint and a Review link. A request
// that expires, with no activity event, leaves the badge and the pinned list. With nothing waiting, a request still
// reaches the badge when the first refresh for it fails.
export async function checkPinnedRequests(page: Page, origin: string, home: string) {
  const env = {
    ...process.env,
    HOME: home,
    OPENPASSWORD_BROKER: origin,
    OPENPASSWORD_HOST_SOCKET: join(home, 'bridge.sock'),
  }
  // With a computer connected the workspace takes no pairing codes: /device says what to do instead of a dead end.
  await page.goto(origin + '/device')
  await page
    .getByRole('status')
    .filter({ hasText: 'This workspace takes no pairing codes' })
    .getByRole('link', { name: 'Settings → Computers' })
    .waitFor()
  await captureBoth(page, 'device-needs-computer', false)
  // Hold the feed's first page until the request is made, so no later event announces it.
  let connect = () => {}
  const connected = new Promise<void>((ok) => (connect = ok))
  await page.route('**/api/admin/activity', async (route) => {
    await connected
    await route.continue()
  })
  await page.goto(origin + '/approvals')
  await page.getByRole('navigation', { name: 'Workspace navigation' }).waitFor()
  const bridge = spawn(process.execPath, ['public/openpassword-cli.cjs', 'host', 'serve'], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const agents: ReturnType<typeof spawn>[] = []
  // Everything each agent printed, by profile; read to the end so a later line never meets a closed pipe.
  const printed = new Map<string, string>()
  // What each agent wrote to stderr, to say why when one fails.
  const complained = new Map<object, string>()
  // An agent on the enrolled computer asks for access; returns its first line, what it was told.
  const ask = async (name: string, profile: string) => {
    const agent = spawn(process.execPath, ['public/openpassword-cli.cjs', 'pair', name], {
      env: { ...env, OPENPASSWORD_AGENT: profile },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    agents.push(agent)
    agent.stderr!.on('data', (chunk) => complained.set(agent, tail(complained.get(agent) ?? '',chunk)))
    printed.set(profile, '')
    return new Promise<string>((resolve, reject) => {
      const fail = (why: string) => {
        clearTimeout(late)
        reject(Error(name + ' ' + why))
      }
      const late = setTimeout(() => fail('was told nothing'), 15000)
      agent.once('error', (error) => fail('did not start: ' + error.message))
      agent.once('close', (code) => fail('ended (' + code + ') before being told anything'))
      agent.stdout!.on('data', (chunk) => {
        const all = printed.get(profile)! + chunk
        printed.set(profile, all)
        if (!all.includes('\n')) return
        clearTimeout(late)
        resolve(all.split('\n')[0])
      })
    })
  }
  const badge = page
    .getByRole('navigation', { name: 'Workspace navigation' })
    .getByLabel(/agent requests? waiting/)
  try {
    await bridgeReady(bridge)
    const said = await ask('Pinned reviewer', 'pinned-reviewer')
    const id = /Approve request (\S+) at (\S+?):? /.exec(said)
    assert.ok(id, 'the agent is told where to get access: ' + said)
    assert.equal(id[2], origin + '/approvals')
    connect()
    const pinned = page.locator('main section.panel')
    await pinned.getByText('Pinned reviewer asks for access').waitFor({ timeout: 5000 })
    await badge.waitFor()
    await captureBoth(page, 'approvals-request', false)
    await pinned.getByRole('button', { name: 'Give Pinned reviewer access' }).click()
    assert.equal(
      await page.getByRole('dialog').getByLabel('Which agent request').inputValue(),
      id[1],
    )
    // One step: the name comes from the request and reading is already ticked, so Give access is the only click.
    const dialog = page.getByRole('dialog')
    assert.equal(await dialog.getByLabel('Agent name').inputValue(), 'Pinned reviewer')
    assert.ok(
      (await dialog.locator('fieldset input[type=checkbox]:checked').count()) > 0,
      'a request starts with the reading operations ticked',
    )
    for (const box of await dialog.locator('fieldset input[type=checkbox]:checked').all())
      assert.doesNotMatch(
        (await box.locator('xpath=..').innerText()) ?? '',
        /Asks you before each one/,
        'only operations that never ask are ticked for you',
      )
    await captureBoth(page, 'approvals-give-access', false)
    const paired = agents.at(-1)!
    const finished = once(paired, 'exit')
    await dialog.getByRole('button', { name: 'Give access' }).click()
    await page
      .getByRole('status')
      .filter({ hasText: /^Pinned reviewer on .+ now has access to .+ for 24 hours\./ })
      .waitFor()
    // The message is shown before the list is read again, so wait for the card to leave.
    await pinned.getByText('Pinned reviewer asks for access').waitFor({ state: 'detached' })
    // The agent's own `openpassword pair` ends by itself once the owner says yes.
    const [code] = (await Promise.race([
      finished,
      new Promise((_, no) => setTimeout(() => no(Error('pair did not finish')), 15000)),
    ])) as [number]
    assert.equal(code, 0, 'openpassword pair failed: ' + diagnostic(complained.get(paired) ?? ''))
    assert.match(printed.get('pinned-reviewer')!, /Device paired/)
    await captureBoth(page, 'approvals-pairing-given', false)
    // What was given belongs to that workspace: another one, chosen on the same page, never shows it.
    const switcher = page.getByRole('button', { name: /^Choose workspace/ })
    const first = (await switcher.innerText()).trim()
    await switcher.click()
    await page.getByRole('button', { name: 'New workspace' }).click()
    await page.getByLabel('Workspace name').fill('Second workspace')
    await page.getByRole('dialog').locator('button.primary').click()
    await page.getByRole('button', { name: 'Choose workspace, current Second workspace' }).waitFor()
    assert.equal(await page.getByRole('status').filter({ hasText: 'now has access' }).count(), 0)
    await switcher.click()
    await page.getByRole('button', { name: first, exact: true }).click()
    await page.getByRole('button', { name: 'Choose workspace, current ' + first }).waitFor()
    // Off the Activity page the badge still follows: a new request is counted without a reload.
    await page.goto(origin + '/settings')
    const later = /Approve request (\S+) at /.exec(await ask('Pinned writer', 'pinned-writer'))
    assert.ok(later, 'the second agent is told where to get access')
    await badge.filter({ hasText: '1' }).waitFor({ timeout: 5000 })
    await captureBoth(page, 'workspace-badge-live', false)
    // A write that waits for the owner: the agent's approval link opens that one request, marked and first, and Deny
    // asks before it acts. The connection's key is synthetic; a denied post is never sent.
    // The owner has a passkey by now, so the console change is approved with it, as the console itself does.
    const posts = await page.evaluate(async () => {
      const body = JSON.stringify({
        provider: 'x',
        label: 'Pinned posts',
        external_identity: 'pinned-example',
        secret: 'synthetic-pinned-check-only',
      })
      // No named function inside: the page has no helper for the names the bundler would add.
      let approval = ''
      let r = await fetch('/api/admin/connections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
      if (r.status === 428) {
        const { id, options } = (await r.json()).approval
        const pk = PublicKeyCredential as typeof PublicKeyCredential & {
          parseRequestOptionsFromJSON(x: unknown): PublicKeyCredentialRequestOptions
        }
        const credential = (await navigator.credentials.get({
          publicKey: pk.parseRequestOptionsFromJSON(options),
        })) as PublicKeyCredential & { toJSON(): unknown }
        const approved = await fetch('/api/profile/passkeys/approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, response: credential.toJSON() }),
        })
        if (!approved.ok) throw Error('approval: ' + approved.status)
        approval = (await approved.json()).proof
        r = await fetch('/api/admin/connections', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'OpenPassword-Approval': approval },
          body,
        })
      }
      if (!r.ok) throw Error('connection: ' + r.status)
      return ((await r.json()) as { connection_id: string }).connection_id
    })
    // The return from a provider sign-in (here faked by its address) lands on Connections with a confirmation, and
    // the marker leaves the address bar.
    await page.goto(origin + '/vault/' + posts + '?connected=' + encodeURIComponent(posts))
    await page
      .getByRole('status')
      .filter({ hasText: 'Pinned posts (pinned-example) is connected.' })
      .waitFor()
    assert.equal(new URL(page.url()).search, '')
    await page.goto(origin + '/approvals')
    const writer = agents.at(-1)!
    const writerPaired = once(writer, 'exit')
    await pinned.getByRole('button', { name: 'Give Pinned writer access' }).click()
    await dialog
      .getByLabel('Service account')
      .selectOption(
        (await dialog.locator('option', { hasText: 'Pinned posts' }).getAttribute('value'))!,
      )
    await dialog.locator('input[value="x.publish"]').check()
    await dialog.getByRole('button', { name: 'Give access' }).click()
    await writerPaired
    const write = (key: string) =>
      new Promise<string>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          ['public/openpassword-cli.cjs', 'operation', 'x.publish', key],
          { env: { ...env, OPENPASSWORD_AGENT: 'pinned-writer' }, timeout: 30000 },
          (error, stdout, stderr) => (error ? reject(cliFailure(error, stderr)) : resolve(stdout)),
        )
        child.stdin!.end(JSON.stringify({ text: 'Synthetic pinned check' }))
      })
    const waiting = JSON.parse(await write('pinned-post-1')) as {
      status: string
      approval_url: string
    }
    assert.equal(waiting.status, 'approval_required')
    await page.goto(waiting.approval_url)
    const linked = page.locator('article[aria-current="true"]')
    await linked.getByText('Post on X', { exact: true }).waitFor()
    assert.equal(
      await page
        .locator('article')
        .filter({ hasText: 'Pinned writer →' })
        .first()
        .getAttribute('aria-current'),
      'true',
    )
    await captureBoth(page, 'approval-linked', false)
    // Opened from another workspace while it still waits: the link says which workspace to check, and offers nothing.
    await switcher.click()
    await page.getByRole('button', { name: 'Second workspace', exact: true }).click()
    await page.getByRole('button', { name: 'Choose workspace, current Second workspace' }).waitFor()
    await page.goto(waiting.approval_url)
    await page
      .getByRole('status')
      .filter({ hasText: 'may belong to another workspace' })
      .filter({ hasText: 'check which workspace you are in' })
      .waitFor()
    assert.equal(await page.getByRole('button', { name: 'Approve request' }).count(), 0)
    await switcher.click()
    await page.getByRole('button', { name: first, exact: true }).click()
    await page.getByRole('button', { name: 'Choose workspace, current ' + first }).waitFor()
    await page.goto(waiting.approval_url)
    await linked.getByText('Post on X', { exact: true }).waitFor()
    await linked.getByRole('button', { name: 'Deny' }).click()
    await linked.getByText('Deny this request?').waitFor()
    await captureBoth(page, 'approval-deny-confirm', false)
    await linked.getByRole('button', { name: 'Yes, deny' }).click()
    await page
      .getByRole('status')
      .filter({ hasText: 'Denied: Post on X for Pinned writer.' })
      .waitFor()
    // The page says so before it has read the list again.
    await page.locator('article[aria-current="true"]').waitFor({ state: 'detached' })
    // A link to a request that is not listed here says what that can mean, not that it is finished.
    await page.goto(waiting.approval_url)
    await page.getByRole('status').filter({ hasText: 'That request is not waiting here.' }).waitFor()
    assert.equal(await page.locator('article[aria-current="true"]').count(), 0)
    // Approvals decides a waiting write in place. Approving only records the decision: the post
    // goes out when the agent asks again, which this check never does.
    for (const approve of [true, false]) {
      const key = approve ? 'pinned-post-2' : 'pinned-post-3'
      assert.equal(JSON.parse(await write(key)).status, 'approval_required')
      await page.goto(origin + '/approvals')
      const card = pinned.locator('article').filter({ hasText: 'Pinned writer →' })
      await card.getByRole('button', { name: approve ? 'Approve request' : 'Deny' }).click()
      if (!approve) await card.getByRole('button', { name: 'Yes, deny' }).click()
      await card.waitFor({ state: 'detached' })
      await page
        .getByRole('status')
        .filter({
          hasText: (approve ? 'Approved' : 'Denied') + ': Post on X for Pinned writer.',
        })
        .waitFor()
    }
    // A deposited key waits in the same list.
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [
          'public/openpassword-cli.cjs',
          'key',
          'deposit',
          'openai',
          'Pinned models',
          'org-pinned',
          '--stdin',
        ],
        { env, timeout: 30000 },
        (error, _stdout, stderr) => (error ? reject(cliFailure(error, stderr)) : resolve()),
      )
      child.stdin!.end('sk-synthetic-pinned-check-only\n')
    })
    await page.goto(origin + '/approvals')
    const deposit = pinned.locator('article').filter({ hasText: 'Pinned models' })
    await deposit.getByText(/^Add a key for .+$/).waitFor()
    await deposit.getByRole('link', { name: 'Review' }).waitFor()
    await captureBoth(page, 'approvals-deposit', false)
    // The tab's title carries the count of what waits, so it shows from another tab.
    assert.match(await page.title(), /^\([1-9]\d*\) OpenPassword/)
    // Adding a deposited key needs a passkey: the page says so before the click, and never leaves Add connection off
    // without a reason. Whether this owner has a passkey here depends on the steps before, so either text is right.
    await deposit.getByRole('link', { name: 'Review' }).click()
    const add = page.getByRole('button', { name: 'Add connection' })
    await page
      .getByText('Adding a key needs your passkey')
      .or(page.getByText('Your passkey confirms it.'))
      .waitFor()
    if (await add.isDisabled())
      await page
        .getByRole('status')
        .filter({ hasText: 'Adding a key needs your passkey' })
        .getByRole('link', { name: 'Add a passkey' })
        .waitFor()
    await captureBoth(page, 'deposit-passkey-reason', false)
    await page.goto(origin + '/settings')
    const expire = (request: string) => {
      const db = new DatabaseSync(join(home, 'vault.sqlite'))
      try {
        assert.equal(db.prepare('UPDATE pairs SET expires=0 WHERE id=?').run(request).changes, 1)
      } finally {
        db.close()
      }
    }
    // Every request asked so far has been answered, so a new one is left waiting to expire.
    const unanswered = /Approve request (\S+) at /.exec(await ask('Pinned expirer', 'pinned-expirer'))
    assert.ok(unanswered, 'the agent is told where to get access')
    await badge.filter({ hasText: '1' }).waitFor({ timeout: 5000 })
    expire(unanswered[1]!)
    await badge.waitFor({ state: 'hidden', timeout: 15000 })
    // The pinned list drops an expired request too.
    const last = /Approve request (\S+) at /.exec(await ask('Pinned leaver', 'pinned-leaver'))
    assert.ok(last, 'the third agent is told where to get access')
    await page.goto(origin + '/approvals')
    await pinned.getByText('Pinned leaver asks for access').waitFor({ timeout: 5000 })
    expire(last[1]!)
    await pinned.getByText('Pinned leaver asks for access').waitFor({ state: 'hidden', timeout: 5000 })
    const workspace = /\/api\/admin\/workspace\?/
    let reads = 0
    const count = (response: { url(): string }) => {
      if (workspace.test(response.url())) reads++
    }
    page.on('response', count)
    await page.goto(origin + '/settings')
    // The page's own read, then the one made when its feed connects: only the request's refresh is left to fail.
    while (reads < 2) await page.waitForResponse(workspace)
    page.off('response', count)
    await badge.waitFor({ state: 'hidden' })
    let failed = false
    await page.route(workspace, (route) => {
      if (failed) return route.continue()
      failed = true
      return route.abort()
    })
    await ask('Pinned retry', 'pinned-retry')
    await badge.filter({ hasText: '1' }).waitFor({ timeout: 10000 })
    assert.ok(failed, 'the first refresh for the request failed')
    await page.unroute(workspace)
    // Notifications, with a stand-in for the browser's: the key in sessionStorage turns it on and names the permission.
    // It is text, because a function sent to the page would carry helpers the page does not have.
    await page.addInitScript({
      content: `{
        const mode = sessionStorage.getItem('pinned-notify')
        if (mode) {
          const said = (window.notified = [])
          Object.defineProperty(document, 'hidden', { get: () => true })
          window.Notification = function (title, options) { said.push(options.body) }
          window.Notification.permission = mode
          window.Notification.requestPermission = () => Promise.resolve(mode)
        }
      }`,
    })
    // It can be turned on before anything waits.
    await page.route(workspace, async (route) => {
      const response = await route.fetch()
      const empty = { requests: [], approvals: [], deposits: [], key_requests: [] }
      await route.fulfill({ response, json: { ...(await response.json()), ...empty } })
    })
    await page.evaluate("sessionStorage.setItem('pinned-notify', 'default')")
    await page.goto(origin + '/activity')
    await page.getByRole('button', { name: 'Notify me when something new waits' }).waitFor()
    assert.equal(await page.locator('.waitingLine').count(), 0)
    await page.unroute(workspace)
    // What already waits when a hidden page loads is not news; what arrives afterwards is.
    await page.evaluate("sessionStorage.setItem('pinned-notify', 'granted')")
    await page.goto(origin + '/settings')
    await page.waitForFunction("/^\\([1-9]/.test(document.title)")
    assert.equal(await page.evaluate('window.notified.length'), 0)
    await ask('Pinned notifier', 'pinned-notifier')
    await page.waitForFunction('window.notified.length === 1', undefined, { timeout: 10000 })
    await page.evaluate("sessionStorage.removeItem('pinned-notify')")
    // A shared service that has run out is extended only by someone who manages it; others are told whom to ask.
    for (const manage of [false, true]) {
      await page.route(workspace, async (route) => {
        const response = await route.fetch()
        const body = await response.json()
        const connections = body.connections.map((c: object) => ({
          ...c,
          access_expires_at: 1000,
          manage,
          recipient_expiries: manage ? {} : undefined,
        }))
        await route.fulfill({ response, json: { ...body, connections } })
      })
      await page.goto(origin + '/agents')
      await page.getByRole('status').filter({ hasText: 'Give access is off because' }).waitFor()
      const extend = await page.getByRole('button', { name: /^Extend / }).count()
      assert.equal(extend > 0, manage, 'Extend is offered to a manager only')
      assert.equal((await page.getByText('Ask whoever manages it to extend it.').count()) > 0, !manage)
      await page.unroute(workspace)
    }
  } finally {
    connect()
    await page.unroute('**/api/admin/activity')
    for (const agent of agents) agent.kill()
    bridge.kill()
  }
}
