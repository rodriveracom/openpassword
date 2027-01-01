'use client'
// Agent access on the item itself: who has this key out now, who may get it without asking, and a drawer to give an agent
// access. The owner's other views of key requests (the approvals queue) are unchanged; this is where access is granted.
import { useCallback, useEffect, useState } from 'react'
import { askName, lengths, quickGrants, quickHours } from './item-access-names'
import type { ReleaseRuleView, SecretAccessView, SecretRuleView } from '../contracts/console/approval-views'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>
type Listing = {
  requests: SecretAccessView[]
  rules: SecretRuleView[]
  items: {
    id: string
    title: string
    version: number
    category: string
    username: string
    signing_document?: boolean
    release_rules: ReleaseRuleView | null
  }[]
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

export function ItemAccess({
  itemId,
  version,
  title,
  category,
  request,
  changed,
}: {
  itemId: string
  version?: number
  title: string
  category?: string
  request: Request
  changed: () => void
}) {
  const [listing, setListing] = useState<Listing>()
  const [open, setOpen] = useState(false)
  const [duration, setLength] = useState<(typeof lengths)[number]['id']>('8')
  const [agent, setAgent] = useState('')
  const [name, setName] = useState(askName(title))
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const read = useCallback(
    () =>
      request('admin/secret-access?view=detail&item=' + encodeURIComponent(itemId)).then(
        (l: Listing) => setListing(l),
        (e: Error) => setNote(e.message),
      ),
    [request,itemId],
  )
  useEffect(() => {
    void read()
    const timer = setInterval(() => {
      if (!document.hidden) void read()
    }, 5000)
    return () => clearInterval(timer)
  }, [read])
  async function act(f: () => Promise<unknown>, done: string) {
    setBusy(true)
    setNote('')
    try {
      await f()
      setNote(done)
      await read()
      changed()
    } catch (e) {
      setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  if (!listing) return <p role="status">Reading agent access…</p>
  const out = listing.requests.filter((r) => r.state === 'approved' && r.item?.id === itemId)
  const recent = listing.requests
    .filter((r) => r.state !== 'approved' && r.state !== 'waiting' && r.item?.id === itemId)
    .slice(0, 5)
  const rules = listing.rules.filter((r) => r.item?.id === itemId)
  const item = listing.items.find((i) => i.id === itemId)
  if (!item || !version || item.version !== version)
    return <p role="alert">This item changed. Reopen it to manage access.</p>
  const expected = { expected_version: version, expected_category: item.category }
  const signer = item?.signing_document === true
  const signing = item?.release_rules ?? null
  const length = signer ? 'signing' : duration
  // Every computer and agent key that has asked for any key, once each.
  const askers = [
    ...new Map(listing.requests.map((r) => [r.host.id + r.key_fingerprint + r.agent, r])).values(),
  ]
  const chosen = askers.find((a) => a.id === agent) ?? askers[0]
  const quick =
    signing || signer
      ? []
      : quickGrants(listing.requests, listing.rules, itemId, askName(title), category)
  return (
    <section className="itemAccess" aria-label="Agent access to this item">
      <div className="cardTitle">
        <h3>With the key itself</h3>
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}>
          Give access
        </button>
      </div>
      {note && <p role="status">{note}</p>}
      {!open && quick.length > 0 && (
        <div className="quickGrant" role="group" aria-label="Allow with one click">
          {quick.map((r) => (
            <button
              key={r.id}
              type="button"
              disabled={busy}
              onClick={() =>
                void act(
                  () =>
                    request('admin/secret-rules', {
                      access_id: r.id,
                      name: askName(title),
                      item_id: itemId,
                      ...expected,
                      hours: quickHours,
                      only_new: true,
                    }),
                  r.agent + ' may get this key for up to ' + quickHours + 'h at a time.',
                )
              }
            >
              Allow {r.agent} on {r.host.label || r.host.id} · key <code>{r.key_fingerprint}</code>
            </button>
          ))}
          <small>
            No approval each time, up to {quickHours}h at a time, until you remove it. It asks for “
            {askName(title)}”.
          </small>
        </div>
      )}
      {open && (
        <form
          className="accessDrawer"
          onSubmit={(e) => {
            e.preventDefault()
            if (!chosen) return
            const way = lengths.find((l) => l.id === length)!
            void act(
              () =>
                way.id === 'signing'
                  ? request(
                      'admin/secret-items/' + itemId + '/rules',
                      { ...expected, access_id: chosen.id, signer },
                      'PUT',
                    )
                  : request('admin/secret-rules', {
                      access_id: chosen.id,
                      name,
                      item_id: itemId,
                      ...expected,
                      hours: way.hours,
                    }),
              way.id === 'signing'
                ? 'Signing rules set.'
                : chosen.agent + ' may get this key for up to ' + way.label + ' at a time.',
            )
          }}
        >
          {askers.length === 0 ? (
            <p>
              No agent has asked for a key yet. On its computer run{' '}
              <code>
                openpassword secret exec --agent NAME --secret VARIABLE=“{askName(title)}” --purpose
                “…” -- COMMAND
              </code>
              ; it then appears here.
            </p>
          ) : (
            <>
              <label>
                Agent
                <select
                  value={chosen?.id ?? ''}
                  onChange={(e) => setAgent(e.target.value)}
                  required
                >
                  {askers.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.agent} on {r.host.label || r.host.id} · key {r.key_fingerprint}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                The name it asks for
                <input
                  value={name}
                  maxLength={100}
                  required
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <div role="radiogroup" aria-label="How long" className="pills">
                {lengths
                  .filter((l) => !signer || l.id === 'signing')
                  .map((l) => (
                    <button
                      key={l.id}
                      type="button"
                      role="radio"
                      aria-checked={length === l.id}
                      className={length === l.id ? 'pill ok' : 'pill'}
                      onClick={() => setLength(l.id)}
                    >
                      {l.label}
                    </button>
                  ))}
              </div>
              {length === 'signing' && (
                <small>
                  Every use needs your approval and expires in ten minutes.
                  {signer &&
                    ' The broker signs the approved file and sends only the Apple credentials to this agent.'}
                </small>
              )}
              <button className="primary" disabled={busy} type="submit">
                Give access
              </button>
            </>
          )}
        </form>
      )}
      {out.length > 0 && <h4>Keys out now</h4>}
      {out.map((r) => (
        <article key={r.id}>
          <div className="grow">
            <strong>{r.agent}</strong>
            <small>
              “{r.name}” on “{r.host.label || r.host.id}” · ends{' '}
              {r.expires_at && when(r.expires_at)} ·{' '}
              {r.delivered_at ? 'last sent ' + when(r.delivered_at) : 'not sent yet'}
            </small>
          </div>
          <button
            disabled={busy}
            onClick={() =>
              void act(() => request('admin/secret-access/' + r.id + '/revoke', {}), 'Revoked.')
            }
          >
            Revoke
          </button>
        </article>
      ))}
      {rules.length > 0 && <h4>Allowed without asking</h4>}
      {rules.map((r) => (
        <article key={r.id}>
          <div className="grow">
            <strong>
              {r.agent} may get “{r.name}”
            </strong>
            <small>
              on “{r.host.label || r.host.id}” · up to {r.hours} hours at a time
              {r.until ? ' · ends ' + when(r.until) : ''}
            </small>
          </div>
          <button
            disabled={busy}
            onClick={() =>
              void act(
                () => request('admin/secret-rules/' + r.id + '?revoke=true', undefined, 'DELETE'),
                'Removed and revoked.',
              )
            }
          >
            Remove
          </button>
        </article>
      ))}
      {signing && (
        <article>
          <div className="grow">
            <strong>Release signing key</strong>
            <small>
              Only {signing.agent} on “{signing.host.label || 'a removed computer'}” · asks every
              time · one use, within 10 minutes
              {signing.signer ? ' · signs here, never sent' : ''}
            </small>
          </div>
          <button
            disabled={busy}
            onClick={() =>
              void act(
                () => request('admin/secret-items/' + itemId + '/rules', undefined, 'DELETE'),
                'Signing rules removed.',
              )
            }
          >
            Remove
          </button>
        </article>
      )}
      {recent.length > 0 && <h4>Recent</h4>}
      {recent.map((r) => (
        <p key={r.id} className="recent">
          {r.agent} · {r.state}
          {r.delivered_at ? ' · sent ' + when(r.delivered_at) : ''}
        </p>
      ))}
      {!out.length && !rules.length && !signing && !recent.length && !open && (
        <p className="note">No agent has this key.</p>
      )}
    </section>
  )
}
