// A loopback door for a program that cannot sign: an unmodified OpenAI SDK points its base address here, and the proxy
// sends each model request on with one grant profile's access token and a fresh proof from the host's signing bridge.
// One process serves one profile, to callers that present the key it wrote for them: a loopback address is open to
// every account on the machine, so reaching it is not enough. Nothing the caller sends chooses the grant, and no key,
// body or token is ever printed.
import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { hostProof } from '@openpassword/client/host-proof'

// The largest request the broker takes on the routes below.
const largest = 1048576
const routes: Record<string, string> = {
  '/v1/chat/completions': 'POST',
  '/v1/embeddings': 'POST',
  '/v1/models': 'GET',
}

function refuse(response: ServerResponse, status: number, message: string) {
  response
    .writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    .end(JSON.stringify({ error: { message, type: 'openpassword_proxy' } }))
}
// The whole body, or nothing when it is too large. What is over the limit is read and dropped, so the answer arrives.
function receive(request: IncomingMessage) {
  return new Promise<Buffer | undefined>((resolve, reject) => {
    const parts: Buffer[] = []
    let size = 0
    request.on('data', (part: Buffer) => {
      size += part.length
      if (size <= largest) parts.push(part)
    })
    request.on('end', () => resolve(size > largest ? undefined : Buffer.concat(parts)))
    request.on('error', reject)
  })
}
// A host proof covers a JSON body as the broker reads it: parsed, then written out again. The bytes sent are the
// caller's own.
function signedForm(body: Buffer) {
  const text = body.toString()
  return JSON.stringify(JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text))
}

const digest = (value: string) => createHash('sha256').update(value).digest()

export function serveProxy(
  origin: string,
  port: number,
  key: string,
  access: () => Promise<string>,
) {
  const expected = digest('Bearer ' + key)
  let own: string[] = []
  async function forward(request: IncomingMessage, response: ServerResponse) {
    // Only this address by its loopback names: a name made to resolve here is turned away.
    if (!own.includes(String(request.headers.host)))
      return refuse(response, 403, 'Address this proxy by its loopback address')
    // A browser names the page it acts for. Nothing here is for a web page.
    if (request.headers.origin !== undefined)
      return refuse(response, 403, 'This proxy does not serve web pages')
    if (!timingSafeEqual(digest(String(request.headers.authorization)), expected))
      return refuse(response, 401, 'Give this proxy’s key as the API key')
    const path = String(request.url),
      method = String(request.method)
    if (!Object.hasOwn(routes, path) || routes[path] !== method)
      return refuse(response, 404, 'This proxy serves chat completions, embeddings and the model list')
    let body: Buffer | undefined,
      signed = ''
    if (method === 'POST') {
      body = await receive(request)
      if (!body) return refuse(response, 413, 'The request is larger than 1 MiB')
      try {
        signed = signedForm(body)
      } catch {
        return refuse(response, 400, 'The request body must be JSON')
      }
    }
    let token: string
    try {
      token = await access()
    } catch (error) {
      const { status } = error as { status?: number }
      return status === 401 || status === 403
        ? refuse(response, 401, 'This grant is no longer available')
        : refuse(response, 502, 'The grant’s access could not be renewed')
    }
    const gone = new AbortController()
    response.once('close', () => gone.abort())
    const authorization = 'Bearer ' + token
    const key = request.headers['idempotency-key']
    // Only these headers go on: whatever credentials or OpenPassword headers the caller sent stay here.
    const answer = await fetch(origin + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.any([gone.signal, AbortSignal.timeout(180000)]),
      headers: {
        ...(await hostProof(origin, method, path, authorization, signed)),
        Authorization: authorization,
        'OpenPassword-Protocol-Version': '1',
        'Accept-Encoding': 'identity',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(typeof key === 'string' ? { 'Idempotency-Key': key } : {}),
      },
      body: body ? new Uint8Array(body) : undefined,
    })
    const type = answer.headers.get('content-type'),
      wait = answer.headers.get('retry-after')
    response.writeHead(answer.status, {
      'Cache-Control': 'no-store',
      ...(type ? { 'Content-Type': type } : {}),
      ...(wait ? { 'Retry-After': wait } : {}),
    })
    const reader = answer.body?.getReader()
    // Each part goes on as it arrives, so that a streamed reply streams.
    while (reader) {
      const part = await reader.read()
      if (part.done) break
      if (!response.write(part.value)) await once(response, 'drain', { signal: gone.signal })
    }
    response.end()
  }
  const server = createServer((request, response) => {
    forward(request, response).catch(() => {
      // A reply that has begun is cut, so that it cannot pass for a whole one.
      if (response.headersSent) response.destroy()
      else refuse(response, 502, 'The broker or the host bridge could not be reached')
    })
  })
  server.on('error', () => {
    console.error('The proxy could not listen on that port')
    process.exitCode = 1
  })
  server.listen(port, '127.0.0.1', () => {
    const bound = (server.address() as AddressInfo).port
    own = ['127.0.0.1:' + bound, 'localhost:' + bound]
    console.log('http://127.0.0.1:' + bound + '/v1')
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => {
      server.close()
      server.closeAllConnections()
    })
}
