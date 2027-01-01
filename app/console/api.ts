// The console's calls to its broker.
import { usePasskey } from '../passkeys-client'
// Waits out a restart: no answer, an updating broker, the console's proxy failing to reach it, or the first attempt
// still being applied. Only for requests that are safe to send again. Any other answer is returned at once.
async function retried(safe: boolean, attempt: () => Promise<Response>) {
  for (const wait of safe ? [500, 1000, 2000, 4000, 8000] : []) {
    try {
      const r = await attempt()
      const updating = r.status === 503 && r.headers.has('Retry-After')
      const unreached =
        [500, 502, 504].includes(r.status) && !r.headers.get('Content-Type')?.includes('json')
      const applying =
        r.status === 409 &&
        (
          await r
            .clone()
            .json()
            .catch(() => null)
        )?.code === 'write_in_progress'
      if (!updating && !unreached && !applying) return r
    } catch {
      // The connection failed. The same request goes again.
    }
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
  return attempt()
}
const gateway = [500, 502, 503, 504]
export const unreachable =
  'OpenPassword is not answering. It may be restarting; try again in a moment.'
// The broker answers in JSON. While it restarts, the answer is a proxy's error page or none at all: said in plain words,
// and marked `away` so that a page waiting on a restart can tell it from a refusal.
async function answered(sent: Promise<Response>): Promise<[Response, any]> {
  let r: Response
  try {
    r = await sent
  } catch {
    throw Object.assign(Error(unreachable), { away: true })
  }
  // A change with nothing to say answers with no body.
  if (r.status === 304) return [r, null]
  if (r.status === 204) return [r, {}]
  try {
    return [r, await r.json()]
  } catch {
    const away = gateway.includes(r.status)
    throw Object.assign(Error(away ? unreachable : 'The server answered in an unexpected form.'), {
      status: r.status,
      away,
    })
  }
}
export async function request(
  path: string,
  body?: unknown,
  method = body ? 'POST' : 'GET',
  etag?: string,
): Promise<any> {
  // One key per change, reused on every retry, so a change sent twice is applied once.
  const key =
    method !== 'GET' &&
    /^(admin|profile)\//.test(path) &&
    !/^admin\/(login|logout|switch|items\/[^/]+\/reveal)$/.test(path)
      ? Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
          b.toString(16).padStart(2, '0'),
        ).join('')
      : undefined
  const send = (proof?: string) =>
    // A read is safe to send again, and so is a change with a key. Any other change is sent once: a late repeat of a
    // workspace switch could undo a newer one.
    retried(method === 'GET' || !!key, () =>
      fetch('/api/' + path, {
        method,
        cache: 'no-store',
        headers: {
          ...(etag && method === 'GET' ? { 'If-None-Match': etag } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(key ? { 'Idempotency-Key': key } : {}),
          ...(proof ? { 'OpenPassword-Approval': proof } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    )
  let [r, data] = await answered(send())
  if (etag && r.status === 304) return null
  if (r.status === 428 && data.approval) {
    const { id, options } = data.approval
    const response = await usePasskey(options)
    const a = await request('profile/passkeys/approve', { id, response })
    ;[r, data] = await answered(send(a.proof))
  }
  if (!r.ok) throw Object.assign(Error(data.detail || 'Request failed'), { status: r.status })
  return data
}
export function readApplications() {
  return request('admin/apps')
}
