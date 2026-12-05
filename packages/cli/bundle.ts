// The preparing host's side of a grant bundle: send the request file, keep each line's device code for its agent.
import { mkdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { OpenPassword } from '@openpassword/client'

type Created = {
  bundle_id: string
  url: string
  sha256: string
  expires_at: string
  lines: { line: number; label: string; pairing_id: string; device_code: string }[]
}

export async function submitBundle(client: OpenPassword, file: string, directory: string) {
  if (!process.env.OPENPASSWORD_HOST_SOCKET)
    throw Error('Set OPENPASSWORD_HOST_SOCKET: only an enrolled host can ask for a bundle of grants')
  if (statSync(file).size > 262144) throw Error('The bundle file exceeds 256 KiB')
  let request: unknown
  try {
    request = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw Error('The bundle file is not readable JSON')
  }
  // Made before anything is sent, so that the codes, which are given once, always have somewhere to go.
  const out = resolve(directory)
  mkdirSync(out, { mode: 0o700 })
  let created: Created
  try {
    created = await client.request<Created>('/v1/bundles', request)
  } catch (error) {
    rmdirSync(out)
    throw error
  }
  const keep = (name: string, text: string) =>
    writeFileSync(join(out, name), text, { mode: 0o600, flag: 'wx', flush: true })
  const lines = created.lines.map(({ device_code, ...line }) => {
    const code_file = 'line-' + String(line.line).padStart(3, '0') + '.code'
    keep(code_file, device_code + '\n')
    return { ...line, code_file }
  })
  keep(
    'bundle.json',
    JSON.stringify(
      {
        bundle_id: created.bundle_id,
        url: created.url,
        sha256: created.sha256,
        expires_at: created.expires_at,
        lines,
      },
      null,
      2,
    ) + '\n',
  )
  console.error('One code per line is in ' + out + '. Give each to its agent. They stop working at ' + created.expires_at + '.')
  console.error('Send the owner this link:')
  console.log(created.url)
}
