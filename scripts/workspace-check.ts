// Workspaces in a real browser: a second workspace made from the switcher shows nothing of the first, switching back
// shows it again, and the switcher lists workspaces in the owner's order. It expects the Connections page of the first
// workspace with the connection `connection` on it, and no passkey yet (owner changes then need no tap). It leaves the
// page where it found it: the first workspace current, and the order as it was.
import assert from 'node:assert/strict'
import type { Page } from 'playwright-core'

export async function checkWorkspaceSwitch(page: Page, origin: string, connection: string) {
  const trigger = page.getByRole('button', { name: /^Choose workspace, current / })
  const current = async () => String(await trigger.getAttribute('aria-label')).replace('Choose workspace, current ', '')
  const first = await current()
  const menuNames = async () => {
    await trigger.click()
    const names = (await page.locator('.spaceMenu button').allInnerTexts())
      .map((s) => s.trim())
      .filter((s) => s !== 'New workspace')
    await page.keyboard.press('Escape')
    return names
  }
  async function switchTo(name: string) {
    await trigger.click()
    await page.locator('.spaceMenu').getByRole('button', { name, exact: true }).click()
    await page.getByRole('button', { name: 'Choose workspace, current ' + name, exact: true }).waitFor()
  }
  const shown = page.getByText(connection, { exact: true })

  // A new workspace, from the switcher.
  await trigger.click()
  await page.locator('.spaceMenu').getByRole('button', { name: 'New workspace' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Workspace name (Required)').fill('Second team')
  await dialog.getByRole('button', { name: 'Create workspace' }).click()
  await dialog.waitFor({ state: 'detached' })
  assert.deepEqual((await menuNames()).sort(), [first, 'Second team'].sort())

  // The second workspace shows nothing of the first; switching back shows it again.
  await switchTo('Second team')
  await shown.waitFor({ state: 'detached' })
  assert.equal(await shown.count(), 0)
  await switchTo(first)
  await shown.waitFor()

  // The owner's order, set through the API, is the switcher's order; by name until then.
  const api = (path: string, data?: object) =>
    data ? page.request.post(origin + '/api/' + path, { data }) : page.request.get(origin + '/api/' + path)
  const spaces = (await (await api('admin/workspace')).json()).workspaces as { id: string; label: string }[]
  const id = (label: string) => spaces.find((s) => s.label === label)!.id
  const before = spaces.map((s) => s.id)
  const reordered = await api('admin/workspaces/order', { ids: [id('Second team'), id(first)] })
  assert.equal(reordered.status(), 200, await reordered.text())
  await page.reload()
  await trigger.waitFor()
  assert.deepEqual(await menuNames(), ['Second team', first])
  assert.equal(await current(), first)
  assert.equal((await api('admin/workspaces/order', { ids: before })).status(), 200)
  await page.reload()
  await shown.waitFor()
}
