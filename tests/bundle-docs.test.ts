// The published schema and example are what other programs are written against, so both are held to the broker's own.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { bundleRequest } from '../server/bundles.ts'

test('the documented example passes the documented schema and the broker', () => {
  const blocks = [
    ...readFileSync('docs/grant-bundles.md', 'utf8').matchAll(/```json\n([\s\S]*?)```/g),
  ].map((m) => JSON.parse(m[1]))
  const [schema, example] = blocks
  const valid = new Ajv2020({ strict: false, validateFormats: false }).compile(schema)
  const check = (value: unknown) => [valid(value), bundleRequest.safeParse(value).success]
  assert.deepEqual(check(example), [true, true])
  const [line] = example.lines
  const lease = line.model_lease
  const { output, ...inputOnly } = lease.tariff
  for (const bad of [
    { ...example, extra: 1 },
    { ...example, lines: [] },
    { ...example, lines: [{ ...line, hours: 721 }] },
    { ...example, lines: [{ ...line, model_lease: { ...lease, tariff: inputOnly } }] },
    {
      ...example,
      lines: [{ ...line, model_lease: { ...lease, tariff: { ...lease.tariff, kind: 'embedding' } } }],
    },
  ])
    assert.deepEqual(check(bad), [false, false], JSON.stringify(bad))
})
