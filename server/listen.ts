// Socket activation: the service manager keeps the listening socket open across restarts and hands it to the broker as
// descriptor 3, so a connection made while the broker restarts waits for it instead of being refused.
import type { FastifyInstance } from 'fastify'
import type { Server } from 'node:http'

export class ListenError extends Error {
  readonly code: 'listen_socket_invalid' | 'listen_socket_foreign'
  constructor(code: 'listen_socket_invalid' | 'listen_socket_foreign', detail: string) {
    super(code + ': ' + detail)
    this.code = code
  }
}
// Whether a socket was handed to this process. Variables naming another process were inherited and are not ours.
export function heldSocket(env: Record<string, string | undefined>, pid: number) {
  if (env.LISTEN_PID !== String(pid)) return false
  if (env.LISTEN_FDS !== '1')
    throw new ListenError('listen_socket_invalid', 'Expected exactly one listening socket')
  return true
}
export async function listen(api: FastifyInstance, held: boolean, port: number) {
  if (!held) return void (await api.listen({ host: '127.0.0.1', port }))
  // Node listens on the descriptor and ignores the host, which keeps Fastify from adding bindings of its own.
  const inherited = { host: '127.0.0.1', fd: 3 }
  try {
    await api.listen(inherited)
  } catch (error) {
    throw new ListenError('listen_socket_invalid', (error as Error).message)
  }
  loopback(api.server, port)
}
// The same for a plain server, which the console is.
export async function listenServer(server: Server, held: boolean, port: number) {
  try {
    await new Promise<void>((done, failed) => {
      server.once('error', failed)
      server.listen(held ? { fd: 3 } : { host: '127.0.0.1', port }, () => {
        server.off('error', failed)
        done()
      })
    })
  } catch (error) {
    if (!held) throw error
    throw new ListenError('listen_socket_invalid', (error as Error).message)
  }
  if (held) loopback(server, port)
}
// Proxies, the console and clients dial this address. A socket anywhere else would expose a service or strand them.
function loopback(server: Server, port: number) {
  const at = server.address()
  if (!at || typeof at === 'string' || at.address !== '127.0.0.1' || at.port !== port) {
    // Closed before anything waiting on it is accepted: this runs in the same turn as the start of listening, and
    // closing the server takes longer than that.
    server.close()
    throw new ListenError('listen_socket_foreign', 'The handed socket must listen on 127.0.0.1:' + port)
  }
}
