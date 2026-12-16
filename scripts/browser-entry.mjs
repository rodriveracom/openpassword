// Refuse the held mode before loading browser harness modules.
if (process.argv.includes('--settings-only')) {
  throw Error('Settings browser mode is held pending isolation qualification')
}
await import('./browser.ts')
