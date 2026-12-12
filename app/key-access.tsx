'use client'
// Keys that agents ask for by name: what waits for the owner, what is out now, and the standing rules. The list reads
// itself again every few seconds while the page is visible, so a request appears without a reload.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReleaseRuleView, SecretAccessView, SecretRuleView } from '../server/secret-access'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>
type Listing = {
  requests: SecretAccessView[]
  rules: SecretRuleView[]
  items: { id: string; title: string; username: string; release_rules: ReleaseRuleView | null }[]
}

const when = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }) + ' UTC'
const refreshMs = 3000

export function KeyAccess({
  busy,
  request,
  work,
  reload,
}: {
  busy: boolean
  request: Request
  work: (f: () => Promise<void>) => Promise<void>
  reload: () => Promise<unknown>
}) {
  const [listing, setListing] = useState<Listing>()
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  // The badge and the rest of the queue come from the workspace: it is read again when what waits here changes.
  const shown = useRef<string>(undefined),
    again = useRef(reload)
  again.current = reload
  const read = useCallback(
    () =>
      request('admin/secret-access').then(
        (l: Listing) => {
          const now = l.requests.filter((r) => r.state === 'waiting').map((r) => r.id).join()
          if (shown.current !== undefined && shown.current !== now) again.current()
          shown.current = now
          setListing(l)
          setProblem('')
        },
        (e: Error) => setProblem(e.message),
      ),
    [request],
  )
  useEffect(() => {
    read()
    const timer = setInterval(() => {
      if (!document.hidden) read()
    }, refreshMs)
    return () => clearInterval(timer)
  }, [read])
  const act = (path: string, body: unknown, method?: string, done?: (answer: any) => string) =>
    work(async () => {
      const answer = await request(path, body, method)
      setNotice(done?.(answer) ?? '')
      await read()
      await reload()
    })
  if (problem && !listing) return <p role="alert">{problem}</p>
  if (!listing) return <p role="status">Reading key requests…</p>
  const signing = listing.items.filter((i) => i.release_rules),
    // Every computer and agent key that has asked, newest first.
    askers = [...new Map(listing.requests.map((r) => [r.host.id + r.key_fingerprint + r.agent, r])).values()]
  const waiting = listing.requests.filter((r) => r.state === 'waiting'),
    live = listing.requests.filter((r) => r.state === 'approved'),
    known = [...new Map(listing.requests.filter((r) => (r.state === 'approved' || r.state === 'revoked' || r.state === 'expired')).map((r) => [r.host.id + r.key_fingerprint + r.agent, r])).values()]
  return (
    <section className="keyAccess" aria-label="Keys for agents">
      {problem && <p role="alert">{problem}</p>}
      {notice && <p role="status">{notice}</p>}
      {waiting.map((r) => (
        <article key={r.id}>
          <form
            className="grow"
            onSubmit={(e) => {
              e.preventDefault()
              const f = new FormData(e.currentTarget)
              act('admin/secret-access/' + r.id + '/approve', {
                item_id: String(f.get('item')),
                hours: Number(f.get('hours')),
                shown_purpose: r.purpose,
                always: f.get('always') === 'on',
              })
            }}
          >
            <strong>
              {r.agent} asks for “{r.name}”
            </strong>
            <small>
              On computer “{r.host.label || r.host.id}” · agent key fingerprint <code>{r.key_fingerprint}</code> · its
              purpose: {r.purpose}
            </small>
            <label>
              Vault item
              <select name="item" required defaultValue={listing.items.find((i) => i.title === r.name)?.id ?? ''}>
                <option value="" disabled>
                  Choose the key to send
                </option>
                {listing.items.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.title}
                    {i.username ? ' · ' + i.username : ''}
                    {i.release_rules ? ' · release signing key: one use, within 10 minutes' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Hours
              <input name="hours" type="number" min={1} max={720} defaultValue={r.hours} required />
            </label>
            <label className="check">
              <input name="always" type="checkbox" /> Always allow this agent to get “{r.name}” without asking me
            </label>
            <small>The computer receives the key itself. Revoking cannot take back a key it has read.</small>
            <div className="actions">
              <button disabled={busy} type="submit">
                Approve
              </button>
              <button disabled={busy} type="button" onClick={() => act('admin/secret-access/' + r.id + '/deny', {})}>
                Deny
              </button>
            </div>
          </form>
        </article>
      ))}
      {live.length > 0 && <h2>Keys out now</h2>}
      {live.map((r) => (
        <article key={r.id}>
          <div className="grow">
            <strong>
              {r.item?.title} → {r.agent}
            </strong>
            <small>
              “{r.name}” on “{r.host.label || r.host.id}” · ends {r.expires_at && when(r.expires_at)} ·{' '}
              {r.delivered_at ? 'last sent ' + when(r.delivered_at) : 'not sent yet'}
              {r.released ? ' · file deleted (' + r.released + ')' : ''}
            </small>
          </div>
          <button
            disabled={busy}
            onClick={() =>
              act('admin/secret-access/' + r.id + '/revoke', {}, undefined, (a) =>
                a.delivered
                  ? 'Revoked. ' +
                    (r.item?.title ?? 'The key') +
                    ' was already sent: change it at its service if it must stop working.'
                  : 'Revoked before it was sent.',
              )
            }
          >
            Revoke
          </button>
        </article>
      ))}
      {listing.rules.length > 0 && <h2>Allowed without asking</h2>}
      {listing.rules.map((rule) => (
        <article key={rule.id}>
          <div className="grow">
            <strong>
              {rule.agent} may get “{rule.name}”
            </strong>
            <small>
              {rule.item?.title ?? 'Item deleted'} · computer “{rule.host.label || rule.host.id}” · agent key{' '}
              <code>{rule.key_fingerprint}</code> · up to {rule.hours} hours at a time
              {rule.until ? ' · rule ends ' + when(rule.until) : ''}
            </small>
          </div>
          <button
            disabled={busy}
            onClick={() => act('admin/secret-rules/' + rule.id + '?revoke=true', undefined, 'DELETE')}
          >
            Remove and revoke
          </button>
        </article>
      ))}
      {known.length > 0 && (
        <details>
          <summary>Allow an agent another key in advance</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const f = new FormData(e.currentTarget)
              act('admin/secret-rules', {
                access_id: String(f.get('agent')),
                name: String(f.get('name')),
                item_id: String(f.get('item')),
                hours: Number(f.get('hours')),
              })
              e.currentTarget.reset()
            }}
          >
            <label>
              Agent
              <select name="agent" required>
                {known.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.agent} on {r.host.label || r.host.id} ({r.key_fingerprint})
                  </option>
                ))}
              </select>
            </label>
            <label>
              The name it will ask for
              <input name="name" required maxLength={100} />
            </label>
            <label>
              Vault item
              <select name="item" required>
                {listing.items.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.title}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Hours at a time
              <input name="hours" type="number" min={1} max={720} defaultValue={8} required />
            </label>
            <button disabled={busy} type="submit">
              Allow
            </button>
          </form>
        </details>
      )}
      {signing.length > 0 && <h2>Release signing keys</h2>}
      {signing.map((i) => (
        <article key={i.id}>
          <div className="grow">
            <strong>{i.title}</strong>
            <small>
              Only {i.release_rules!.agent} on “{i.release_rules!.host.label || 'a removed computer'}” (agent key{' '}
              <code>{i.release_rules!.key_fingerprint}</code>) · asks every time · one use, within 10 minutes
              {i.release_rules!.signer ? ' · signs here, the signing key is never sent' : ''}
            </small>
          </div>
          <button disabled={busy} onClick={() => act('admin/secret-items/' + i.id + '/rules', undefined, 'DELETE')}>
            Remove signing rules
          </button>
        </article>
      ))}
      {askers.length > 0 && listing.items.length > 0 && (
        <details>
          <summary>Make a key a release signing key</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const f = new FormData(e.currentTarget)
              act(
                'admin/secret-items/' + String(f.get('item')) + '/rules',
                { access_id: String(f.get('asker')), signer: f.get('signer') === 'on' },
                'PUT',
              )
            }}
          >
            <label>
              Vault item
              <select name="item" required>
                {listing.items.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.title}
                  </option>
                ))}
              </select>
            </label>
            <label>
              The only computer and agent that may ask
              <select name="asker" required>
                {askers.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.agent} on {r.host.label || r.host.id} ({r.key_fingerprint})
                  </option>
                ))}
              </select>
            </label>
            <label className="check">
              <input name="signer" type="checkbox" /> Release signer: its Ed25519 key signs here and is never sent
            </label>
            <small>
              Every use then needs your approval, lasts 10 minutes and can be fetched once. Standing rules and live
              access for this item end now.
            </small>
            <button disabled={busy} type="submit">
              Set signing rules
            </button>
          </form>
        </details>
      )}
    </section>
  )
}
