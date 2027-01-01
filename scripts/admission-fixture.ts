// Isolated conformance store only. Both drivers get the exact production schema.
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { installEngineSchema } from '../server/engine-schema.ts'
import { billing, tariff } from '../server/billing.ts'
import { service } from '../server/service.ts'

const home = process.argv[2]
mkdirSync(home, { mode: 0o700 })
const api = service(home)
await api.ready()
await api.close()
const db = new DatabaseSync(join(home, 'vault.sqlite'))
try {
  installEngineSchema(db)
  billing(db).configure(
    'fixture',
    tariff.parse({
      kind: 'embedding',
      budget_micro_usd: 5,
      input: 0,
      source: 'https://example.invalid/',
      as_of: '2026-12-31',
    }),
  )
} finally {
  db.close()
}
