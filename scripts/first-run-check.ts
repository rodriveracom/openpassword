// Checks and captures for the screens a person meets before anything is set up.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Locator, Page } from 'playwright-core'

// Saves one screen in both palettes when OPENPASSWORD_SCREEN_CAPTURES names a directory.
// A screen laid over the page is captured as the window shows it.
export async function captureBoth(page: Page, name: string, fullPage = true) {
  const dir = process.env.OPENPASSWORD_SCREEN_CAPTURES
  if (!dir) return
  await mkdir(dir, { recursive: true })
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    const path = join(dir, name + '-' + colorScheme + '.png')
    await page.screenshot({ path, animations: 'disabled', fullPage })
  }
  await page.emulateMedia({ colorScheme: null })
}

// Every field says whether it is needed, and a shell command appears only on the screen meant for the person who
// installed the server.
export async function checkScreen(page: Page, name: string, command = false) {
  await check(page.locator('.loginForm'), name, command)
  await captureBoth(page, name)
}

// The workspace page with everything on it opened, and the two forms it leads to.
export async function checkWorkspace(page: Page) {
  const panel = page.locator('.panel')
  await page.getByRole('heading', { name: 'How you sign in' }).waitFor()
  await captureBoth(page, 'workspace')
  const open = (value: boolean) =>
    panel.locator('details').evaluateAll((all, value) => {
      for (const one of all) (one as HTMLDetailsElement).open = value
    }, value)
  await open(true)
  await check(panel, 'workspace', false)
  await captureBoth(page, 'workspace-opened')
  await open(false)
  for (const [button, name] of [
    ['Add member', 'add-member'],
    ['Register app', 'register-app'],
  ]) {
    await page.getByRole('button', { name: button, exact: true }).click()
    const dialog = page.getByRole('dialog')
    await check(dialog, name, false)
    await captureBoth(page, name)
    await dialog.getByRole('button', { name: 'Close dialog' }).click()
  }
}

// The grant bundle page with its folded parts opened: fields marked, no commands, and on a phone the wide table scrolls
// inside the page rather than moving it.
export async function checkBundle(page: Page, name: string) {
  const bundle = page.locator('.bundle')
  await bundle.waitFor()
  await bundle.locator('details').evaluateAll((all) => {
    for (const one of all) (one as HTMLDetailsElement).open = true
  })
  await check(page.locator('.canvas'), name, false)
  await captureBoth(page, name)
  const size = page.viewportSize()
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name)
  await captureBoth(page, name + '-phone')
  if (size) await page.setViewportSize(size)
}

async function check(scope: Locator, name: string, command: boolean) {
  await scope.waitFor()
  const unmarked = await scope
    .locator('form input:not([readonly]), form select, form textarea')
    .evaluateAll((fields) =>
      fields
        .filter(
          (field) =>
            !/\((Required|Optional)[^)]*\)/.test(
              // A group of choices may say it once, in its heading.
              ((field as HTMLInputElement).labels?.[0]?.textContent ?? '') +
                (field.closest('fieldset')?.querySelector('legend')?.textContent ?? ''),
            ),
        )
        .map((field) => field.outerHTML),
    )
  assert.deepEqual(unmarked, [], name)
  assert.equal(
    /setup-code|sudo |\.cjs|\/var\/lib|\/opt\/|openpassword (host|pair|connect)/.test(
      await scope.innerText(),
    ),
    command,
    name,
  )
}

// The forms behind the buttons on a page, each opened, checked and closed again.
export async function checkDialog(page: Page, button: string, name: string) {
  await page.getByRole('button', { name: button, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('details').evaluateAll((all) => {
    for (const one of all) (one as HTMLDetailsElement).open = true
  })
  await check(dialog, name, false)
  await captureBoth(page, name)
  await dialog.getByRole('button', { name: 'Close dialog' }).click()
}

// A new installation whose host names a Google owner. The status answer stands in for those host settings.
export async function checkGoogleSetup(page: Page, origin: string) {
  const status = '**/api/auth/status'
  await page.route(status, (route) =>
    route.fulfill({
      json: {
        setup: true,
        origin,
        providers: ['google'],
        google_owner: true,
        owner_hint: 'o•••@e•••.com',
        setup_help: 'service',
      },
    }),
  )
  await page.reload()
  await page.getByRole('button', { name: 'Continue with Google' }).waitFor()
  await page.getByText('o•••@e•••.com').waitFor()
  await checkScreen(page, 'first-run-google')
  await page.getByRole('button', { name: 'Other ways to set up' }).click()
  await page.getByLabel('Setup code (Required)', { exact: true }).waitFor()
  await checkScreen(page, 'first-run-google-other', true)
  await page.getByRole('button', { name: 'Back to Google sign-in' }).click()
  await page.getByRole('button', { name: 'Continue with Google' }).waitFor()
  await page.goto(origin + '/?signin=failed')
  await page.getByRole('alert').filter({ hasText: 'That did not work' }).waitFor()
  await checkScreen(page, 'first-run-google-failed')
  await page.unroute(status)
  await page.goto(origin)
}
