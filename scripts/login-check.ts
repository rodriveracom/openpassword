import { bridgeReady, diagnostic, tail } from './cli-diagnostics.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import type { Page } from 'playwright-core'
import { captureBoth } from './first-run-check.ts'

// `home` holds the identity of a host that is already enrolled at `origin`, and `page` is signed in as its owner, who
// has a passkey. An agent on that computer asks for a login: the Approvals page says the username is sent too, an item
// without one cannot be chosen, and after the owner approves, the command gets both.
export async function checkLoginApproval(page: Page, origin: string, home: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    OPENPASSWORD_BROKER: origin,
    OPENPASSWORD_HOST_SOCKET: join(home, 'login-bridge.sock'),
  }
  delete env.ZEO_ROOT
  await page.goto(origin + '/approvals')
  for (const [title, username] of [
    ['demo login', 'demo@example.invalid'],
    ['demo key only', ''],
  ]) {
    // The owner has a passkey by now, so a new item is approved with it, as the console itself does.
    await page.evaluate(
      async (body) => {
        // No named function inside: the page has no helper for the names the bundler would add.
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        let r = await fetch('/api/admin/items', { method: 'POST', headers, body })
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
            headers,
            body: JSON.stringify({ id, response: credential.toJSON() }),
          })
          if (!approved.ok) throw Error('approval: ' + approved.status)
          headers['OpenPassword-Approval'] = (await approved.json()).proof
          r = await fetch('/api/admin/items', { method: 'POST', headers, body })
        }
        if (!r.ok) throw Error('item: ' + r.status + ' ' + (await r.text()))
      },
      JSON.stringify({ title, username, value: 'synthetic-login-check-only' }),
    )
  }
  const bridge = spawn(process.execPath, ['public/openpassword-cli.cjs', 'host', 'serve'], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  try {
    await bridgeReady(bridge)
    const agent = spawn(
      process.execPath,
      [
        'public/openpassword-cli.cjs',
        ...'secret exec --agent browser --login DEMO=demo --purpose login-check --wait 60 --'.split(' '),
        process.execPath,
        '-e',
        'console.log(process.env.DEMO_USERNAME, process.env.DEMO_PASSWORD === "synthetic-login-check-only")',
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let out = '',
      said = ''
    agent.stdout!.on('data', (part) => (out += part))
    agent.stderr!.on('data', (part) => (said = tail(said,part)))
    const done = once(agent, 'close')
    const asked = page.locator('section.keyAccess article').filter({ hasText: 'browser asks for the login' })
    await asked.waitFor({ timeout: 15000 })
    await asked.getByText('The computer receives the item’s username and its password.').waitFor()
    const choose = asked.getByLabel('Login item')
    assert.equal(await choose.locator('option', { hasText: 'demo key only' }).isDisabled(), true)
    await choose.selectOption((await choose.locator('option', { hasText: 'demo login' }).getAttribute('value'))!)
    await captureBoth(page, 'login-approval', false)
    await asked.getByRole('button', { name: 'Approve' }).click()
    assert.equal((await done)[0], 0, diagnostic(said))
    assert.equal(out, 'demo@example.invalid true\n')
    await page.getByText('· username and password ·').waitFor()
  } finally {
    bridge.kill()
  }
  console.log('Login request: the Approvals page named the username, and the command got both.')
}
