'use client'
import { useEffect, useState, useCallback } from 'react'
import { CopyableValue } from './copyable'
import { hostCommands, releasePage, servedDigests, type Digests } from './host-commands'
export { releasePage }
type Host = { id: string; label: string; revoked: number; enrolled: number; expires: number }
// While a code waits, the panel looks again this often, so the computer shows as connected without a reload.
const waitPoll = 3000
export function HostDirectory({
  hosts,
  managed,
  version,
  packaged,
  request,
  reload,
}: {
  hosts: Host[]
  managed: boolean
  version: string
  // Whether this server runs a packaged release, whose GitHub release notes carry its digests. A source checkout has no
  // release page to compare with, so none is linked.
  packaged: boolean
  request: (path: string, body?: unknown, method?: string) => Promise<any>
  reload: () => Promise<unknown>
}) {
  // The code exists only on this page: the server keeps its digest. It stays here, hidden or shown, until it is used or
  // expires, so hiding it is never final.
  const [ticket, T] = useState(''),
    [shown, V] = useState(true),
    [error, E] = useState(''),
    [busy, B] = useState(false),
    // The served installer and CLI digests, '' while loading, or null when either could not be read: then no block.
    [digest, D] = useState<Digests | null | ''>('')
  useEffect(() => {
    let live = true
    servedDigests((path) => fetch(path, { cache: 'no-store' }).then((r) => (r.ok ? r.text() : '')))
      .then((d) => live && D(d))
      .catch(() => live && D(null))
    return () => {
      live = false
    }
  }, [])
  // The code's computer, while it still waits for this code; once connected, removed or expired, the code is dropped.
  const waiting = ticket ? hosts.find((h) => h.id === ticket.slice(0, 36)) : undefined
  const pending =
    ticket && waiting && !waiting.revoked && !waiting.enrolled && waiting.expires > Date.now()
      ? waiting
      : undefined
  const joined = ticket && waiting && !waiting.revoked && waiting.enrolled ? waiting : undefined
  const pendingId = pending?.id
  useEffect(() => {
    if (!pendingId) return
    const timer = setInterval(() => {
      if (!document.hidden) void reload().catch(() => {})
    }, waitPoll)
    return () => clearInterval(timer)
  }, [pendingId, reload])
  async function act(fn: () => Promise<void>) {
    B(true)
    E('')
    try {
      await fn()
      await reload()
    } catch (e) {
      E((e as Error).message)
    } finally {
      B(false)
    }
  }
  return (
    <section className="authentication">
      <h2>Computers</h2>
      <p>
        Connect each computer that runs agents; each agent on it then asks for its own agent access.
        {managed
          ? ' In this workspace agents always ask through a connected computer.'
          : ' Once the first computer is connected, agents set up without one stop working until they are connected through a computer.'}
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          const label = new FormData(e.currentTarget).get('label')
          void act(async () => {
            T((await request('admin/hosts', { label })).ticket)
            V(true)
          })
        }}
      >
        <label>
          Computer name (Required)
          <input name="label" required maxLength={100} placeholder="Office laptop" />
        </label>
        <button disabled={busy}>Create connection code</button>
      </form>
      {pending && (
        <section className="connectionCode">
          {digest ? (
            <>
              <p>
                On {pending.label}, paste these commands into a terminal (Node.js 24+). They install
                the <code>openpassword</code> command, then connect the computer:
              </p>
              <CopyableValue
                value={hostCommands(location.origin, digest)}
                what="commands"
                multiline
              />
              <p className="cliDigest">
                <small>
                  These commands run only OpenPassword v{version}&apos;s installer, digest{' '}
                  <code className="installerDigest">{digest.installer}</code>, and it installs only that
                  version&apos;s command, digest <code className="commandDigest">{digest.cli}</code>.{' '}
                  {packaged ? (
                    <>
                      To check them once, compare both with the digests on the{' '}
                      <a href={releasePage(version)} target="_blank" rel="noreferrer">
                        v{version} release page
                      </a>
                      .
                    </>
                  ) : (
                    <span className="unpackaged">
                      This server runs from a source checkout, not a packaged release, so there is no release page
                      to compare them with; they are only this server&apos;s claim.
                    </span>
                  )}
                </small>
              </p>
            </>
          ) : digest === null ? (
            <p role="alert">
              The digests of the installer and the openpassword command could not be read, so the commands are not
              shown. Reload the page to try again.
            </p>
          ) : (
            <p>Loading the commands…</p>
          )}
          <p>
            At its prompt, paste this code before{' '}
            {new Date(pending.expires).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })}
            . Leave the terminal open: it keeps the computer connected. Agents on it set the same{' '}
            <code>OPENPASSWORD_BROKER</code> and <code>OPENPASSWORD_HOST_SOCKET</code>, then run{' '}
            <code>openpassword pair</code>.
          </p>
          {shown ? (
            <>
              <CopyableValue value={ticket} what="code" />
              <button type="button" onClick={() => V(false)}>
                Hide code
              </button>
            </>
          ) : (
            <button type="button" onClick={() => V(true)}>
              Show code
            </button>
          )}
          <p>
            <small>
              Hiding keeps the code on this page until it is used or expires. If you leave or reload
              the page, it cannot be shown again: remove the computer and create a new code.
            </small>
          </p>
        </section>
      )}
      {joined && (
        <p role="status">{joined.label} is connected. Agents on it can now ask for agent access.</p>
      )}
      {hosts.map((h) => (
        <article key={h.id}>
          <strong>{h.label}</strong>
          <small>
            {h.revoked
              ? 'Removed'
              : h.enrolled
                ? 'Connected'
                : h.expires > Date.now()
                  ? 'Waiting for the computer'
                  : 'Code expired'}
          </small>
          {!h.revoked && (
            <button
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await request('admin/hosts/' + h.id, undefined, 'DELETE')
                  T('')
                })
              }
            >
              Remove computer {h.label}
            </button>
          )}
        </article>
      ))}
      {error && <p role="alert">{error}</p>}
      <FleetKeys request={request} reload={reload} />
    </section>
  )
}

type FleetKey = {
  id: string
  label: string
  key_fingerprint: string
  computers: number
  expires_at: string
  revoked: boolean
  enrolled: { id: string; label: string; revoked: boolean }[]
}
// Keys that connect computers without an act here for each. Only the owner may list them, so for anyone else this
// shows nothing.
function FleetKeys({
  request,
  reload,
}: {
  request: (path: string, body?: unknown, method?: string) => Promise<any>
  reload: () => Promise<unknown>
}) {
  const [keys, K] = useState<FleetKey[]>(),
    [problem, P] = useState('')
  const read = useCallback(() => request('admin/fleet-keys').then(K, () => K(undefined)), [request])
  useEffect(() => {
    void read()
  }, [read])
  const act = async (fn: () => Promise<unknown>) => {
    P('')
    try {
      await fn()
      await read()
      await reload()
    } catch (e) {
      P((e as Error).message)
    }
  }
  if (!keys) return null
  return (
    <details>
      <summary>Fleet enrollment keys</summary>
      <p>
        A fleet key connects computers with no approval for each. It can do nothing else, and a computer it connects gets
        no API key until you approve one.
      </p>
      {keys.map((k) => (
        <article key={k.id}>
          <strong>{k.label}</strong>
          <small>
            <code>{k.key_fingerprint}</code> · {k.enrolled.length} of {k.computers} computers
            {k.enrolled.length > 0 && ': ' + k.enrolled.map((h) => h.label + (h.revoked ? ' (removed)' : '')).join(', ')} ·{' '}
            {k.revoked ? 'Revoked' : 'ends ' + new Date(k.expires_at).toLocaleDateString('en-GB')}
          </small>
          {!k.revoked && (
            <button type="button" onClick={() => act(() => request('admin/fleet-keys/' + k.id, undefined, 'DELETE'))}>
              Revoke {k.label}
            </button>
          )}
          {k.enrolled.some((h) => !h.revoked) && (
            <button
              type="button"
              onClick={() => act(() => request('admin/fleet-keys/' + k.id + '?computers=true', undefined, 'DELETE'))}
            >
              Revoke {k.label} and remove its computers
            </button>
          )}
        </article>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          const f = new FormData(e.currentTarget)
          void act(() =>
            request('admin/fleet-keys', {
              label: String(f.get('label')),
              key: String(f.get('key')).trim(),
              computers: Number(f.get('computers')),
              days: Number(f.get('days')),
            }),
          )
        }}
      >
        <label>
          Name (Required)
          <input name="label" required maxLength={100} />
        </label>
        <label>
          Public key (Required, 43 characters)
          <input name="key" required pattern="\s*[A-Za-z0-9_\-]{43}\s*" />
        </label>
        <label>
          Computers (Required)
          <input name="computers" type="number" min={1} max={50} defaultValue={5} required />
        </label>
        <label>
          Days (Required)
          <input name="days" type="number" min={1} max={365} defaultValue={90} required />
        </label>
        <button type="submit">Add fleet key</button>
      </form>
      {problem && <p role="alert">{problem}</p>}
    </details>
  )
}
