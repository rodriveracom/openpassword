import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import type { Page } from 'playwright-core'
import { captureBoth } from './first-run-check.ts'

// `home` holds the identity of a host that is already enrolled at `origin`, and `page` is signed in as its owner.
// An agent on that computer asks for access while /activity is open: the request appears pinned at the top within
// five seconds without a reload, the Activity tab counts it, and Give access opens with that request chosen.
export async function checkPinnedRequests(page: Page, origin: string, home: string) {
  const env = {
    ...process.env,
    HOME: home,
    OPENPASSWORD_BROKER: origin,
    OPENPASSWORD_HOST_SOCKET: join(home, 'bridge.sock'),
  }
  await page.goto(origin + '/activity')
  await page.getByRole('status').filter({ hasText: 'Live' }).waitFor()
  const bridge = spawn(process.execPath, ['public/openpassword-cli.cjs', 'host', 'serve'], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let agent: ReturnType<typeof spawn> | undefined
  try {
    await once(bridge.stderr!, 'data')
    agent = spawn(process.execPath, ['public/openpassword-cli.cjs', 'pair', 'Pinned reviewer'], {
      env: { ...env, OPENPASSWORD_AGENT: 'pinned-reviewer' },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let said = ''
    for await (const chunk of agent.stdout!) {
      said += chunk
      if (said.includes('\n')) break
    }
    const id = /Give access to request (\S+) at (\S+)/.exec(said)
    assert.ok(id, 'the agent is told where to get access: ' + said)
    assert.equal(id[2], origin + '/activity')
    const pinned = page.locator('section.pinned')
    await pinned.getByText('Pinned reviewer asks for access').waitFor({ timeout: 5000 })
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByLabel(/agent requests? waiting/)
      .waitFor()
    await captureBoth(page, 'activity-pinned-request', false)
    await pinned.getByRole('button', { name: 'Give Pinned reviewer access' }).click()
    assert.equal(
      await page.getByRole('dialog').getByLabel('Which agent request').inputValue(),
      id[1],
    )
    await captureBoth(page, 'activity-pinned-give-access', false)
    await page.getByRole('button', { name: 'Close dialog' }).click()
  } finally {
    agent?.kill()
    bridge.kill()
  }
}
