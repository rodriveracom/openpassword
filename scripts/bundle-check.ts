import { bridgeReady, cliFailure } from './cli-diagnostics.ts'
// A grant bundle in a real browser: the built CLI asks through the host's signing bridge, and the owner decides.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from 'playwright-core'
import { captureBoth, checkBundle } from './first-run-check.ts'

const line = (label: string) => ({
  label,
  provider: 'openai',
  operations: ['openai.chat'],
  hours: 168,
  model_lease: {
    model: 'example-model',
    calls: 200,
    max_tokens: 1024,
    tariff: {
      budget_micro_usd: 1500000,
      input: 250000,
      output: 2000000,
      source: 'https://example.com/pricing',
      as_of: '2026-12-04',
    },
  },
})

// `home` holds the identity of a host that is already enrolled at `origin`.
export async function checkBundles(page: Page, origin: string, home: string) {
  const env = {
    ...process.env,
    HOME: home,
    OPENPASSWORD_BROKER: origin,
    OPENPASSWORD_HOST_SOCKET: join(home, 'bridge.sock'),
  }
  const cli = (args: string[], input = '', agent = '') =>
    new Promise<string>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        ['public/openpassword-cli.cjs', ...args],
        { env: { ...env, OPENPASSWORD_AGENT: agent }, timeout: 30000 },
        (error, stdout, stderr) => (error ? reject(cliFailure(error, stderr)) : resolve(stdout.trim())),
      )
      child.stdin!.end(input)
    })
  const bridge = spawn(process.execPath, ['public/openpassword-cli.cjs', 'host', 'serve'], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  try {
    await bridgeReady(bridge)
    const file = join(home, 'bundle.json')
    writeFileSync(
      file,
      JSON.stringify({
        name: 'Example trial',
        note: 'Model access for two example agents',
        lines: [line('writer'), line('reviewer')],
      }),
    )
    const codes = join(home, 'bundle-codes')
    await page.goto(await cli(['bundle', 'submit', file, codes]))
    await page.getByRole('button', { name: 'Add your OpenAI key' }).waitFor()
    assert.ok(await page.getByRole('button', { name: 'Approve all' }).isDisabled())
    // The disabled button says why, naming the fix.
    await page
      .getByRole('status')
      .filter({ hasText: 'Approve all is off until you add your OpenAI key.' })
      .waitFor()
    await page.getByText('total spending limit $3.00').waitFor()
    await checkBundle(page, 'bundle-needs-key')
    await page.getByRole('button', { name: 'Add your OpenAI key' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Account name').fill('Example model account')
    await dialog.getByLabel('Account email or ID').fill('team@example.com')
    await dialog.getByLabel('Key or password from the service').fill('synthetic-browser-only')
    await dialog.getByRole('button', { name: 'Save connection' }).click()
    await page.getByLabel('OpenAI service account').waitFor()
    await checkBundle(page, 'bundle-open')
    await page.getByRole('button', { name: 'Approve all' }).click()
    await page.getByRole('heading', { name: /^Agent access is active on all 2 lines\./ }).waitFor()
    await cli(['bundle', 'collect'], readFileSync(join(codes, 'line-001.code'), 'utf8'), 'writer')
    await page.reload()
    await page.getByText('1 of 2 collected so far.').waitFor()
    await checkBundle(page, 'bundle-approved')
    await page.getByRole('button', { name: 'Stop all 2' }).click()
    await page.getByRole('button', { name: 'Yes, stop them' }).click()
    await page.getByRole('heading', { name: 'All agent access from this request is stopped.' }).waitFor()
    await captureBoth(page, 'bundle-stopped')
    const link = await cli(['bundle', 'submit', file, codes + '-again'])
    // The broker's clock cannot be moved from here: the expired page is shown from the same answer, marked expired.
    const answer = '**/api/admin/bundles/*'
    await page.route(answer, async (route) => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...(await response.json()), state: 'expired' } })
    })
    await page.goto(link)
    await page.getByRole('heading', { name: 'This request expired. Nothing was created.' }).waitFor()
    await captureBoth(page, 'bundle-expired')
    await page.unroute(answer)
    await page.reload()
    await page.getByRole('button', { name: 'Refuse', exact: true }).click()
    await page.getByRole('heading', { name: 'You refused this request. Nothing was created.' }).waitFor()
    await captureBoth(page, 'bundle-refused')
    console.log('Grant bundle: key added from the page, all approved at once, collected, stopped and refused.')
  } finally {
    bridge.kill()
  }
}
