'use client'
// Keys that agents ask for by name: what waits for the owner, what is out now, and the standing rules. The list reads
// itself again every few seconds while the page is visible, so a request appears without a reload.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ReleaseRuleView,
  SecretAccessView,
  SecretRuleView,
} from '../contracts/console/approval-views'

type Request = (path: string, body?: unknown, method?: string, etag?: string) => Promise<any>
type Listing = {
  tag?: string
  requests: SecretAccessView[]
  rules: SecretRuleView[]
  items: {
    id: string
    title: string
    username: string
    version: number
    category: string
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
const refreshMs = 3000

// A poll must never silently advance the version that the owner selected.
const selection = (i: Listing['items'][number]) =>
  JSON.stringify([i.id, i.version, i.category, i.release_rules])

function ItemPicker({
  request,
  r,
  create,
}: {
  request: Request
  r: SecretAccessView
  create?: (category: string) => void
}) {
  const login = r.login
  const [category, filter] = useState('')
  const [selected, select] = useState('')
  const [prefix, search] = useState('')
  const [pages, navigate] = useState([''])
  const [choices, setChoices] = useState<string[]>([])
  const [indexing, progress] = useState(false)
  const [result, show] = useState<{ items: Listing['items']; next: string | null }>()
  const [error, problem] = useState('')
  const after = pages[pages.length - 1]
  useEffect(() => {
    let closed = false,
      busy = false,
      tag: string | undefined
    let resume: ReturnType<typeof setTimeout> | undefined
    show(undefined)
    progress(false)
    problem('')
    const path =
      'admin/secret-access?' +
      new URLSearchParams({ view: 'items', prefix, after, ...(category ? { category } : {}) })
    async function update() {
      if (busy || document.hidden) return
      busy = true
      try {
        const next = await request(path, undefined, 'GET', tag)
        if (!closed && next) {
          setChoices(next.categories)
          progress(!!next.indexing)
          if (next.indexing) {
            show(undefined)
            tag = undefined
            clearTimeout(resume)
            resume = setTimeout(update, 60)
            return
          }
          tag = next.tag
          show(next)
          problem('')
        }
      } catch (e) {
        if (!closed) {
          tag = undefined
          show(undefined)
          problem((e as Error).message)
        }
      } finally {
        busy = false
      }
    }
    const start = setTimeout(update, prefix ? 180 : 0)
    const poll = setInterval(update, refreshMs)
    return () => {
      closed = true
      clearTimeout(resume)
      clearTimeout(start)
      clearInterval(poll)
    }
  }, [request, prefix, after, category])
  const items = result?.items ?? []
  function turn(to: string[]) {
    navigate(to)
    select('')
    show(undefined)
  }
  const eligible = items.filter(
    (i) => !login || (!i.release_rules && i.category !== 'release_signing_key'),
  )
  const visible = eligible.filter((i) => !category || i.category === category)
  const current = visible.find(
    (i) =>
      selection(i) === selected &&
      (!login || !!i.username) &&
      (!i.signing_document || i.release_rules?.signer),
  )
  return (
    <>
      <label>
        Find by title
        <input
          type="search"
          maxLength={200}
          value={prefix}
          placeholder="Start typing a title"
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault()
          }}
          onChange={(e) => {
            search(e.target.value)
            turn([''])
          }}
        />
      </label>
      {error && <small role="alert">{error}</small>}
      {indexing && <small role="status">Checking older vault items…</small>}
      {pages.length > 1 && (
        <button type="button" onClick={() => turn(pages.slice(0, -1))}>
          Previous items
        </button>
      )}
      {result?.next && (
        <button type="button" onClick={() => turn([...pages, result.next!])}>
          Next items
        </button>
      )}
      <label>
        Category
        <select
          value={category}
          onChange={(e) => {
            filter(e.target.value)
            turn([''])
          }}
        >
          <option value="">All categories</option>
          {[...new Set([...choices.filter((c) => !login || c !== 'release_signing_key'), category])]
            .filter(Boolean)
            .sort()
            .map((c) => (
              <option key={c} value={c}>
                {c.replaceAll('_', ' ')}
              </option>
            ))}
        </select>
      </label>
      <label>
        {login ? 'Login item' : 'Vault item'}
        <select
          name="item"
          required
          value={current ? selected : ''}
          onChange={(e) => select(e.target.value)}
        >
          <option value="" disabled>
            {login ? 'Choose the login to send' : 'Choose the key to send'}
          </option>
          {visible.map((i) => (
            <option
              key={i.id}
              value={selection(i)}
              disabled={(login && !i.username) || (i.signing_document && !i.release_rules?.signer)}
            >
              {i.title}
              {i.username ? ' · ' + i.username : ''} · {i.category.replaceAll('_', ' ')} ·{' '}
              {i.id.slice(-8)} · v{i.version}
              {i.signing_document && !i.release_rules?.signer
                ? ' · configure signing on this item first'
                : ''}
            </option>
          ))}
        </select>
      </label>
      {selected && !current && (
        <small role="alert">Item changed. Choose it again before approving.</small>
      )}
      {create && (
        <button
          type="button"
          className="quietLink"
          onClick={() => create(category || (login ? 'login' : ''))}
        >
          Create item
        </button>
      )}
      {current?.release_rules ? (
        <>
          <input type="hidden" name="hours" value="1" />
          <small>
            One use within ten minutes.{' '}
            {current.release_rules.signer
              ? 'The broker signs the approved file. The agent receives the Apple credentials.'
              : 'The agent receives the key.'}
          </small>
        </>
      ) : (
        <div key={current?.id ?? ''}>
          <label>
            Hours
            <input name="hours" type="number" min={1} max={720} defaultValue={r.hours} required />
          </label>
          <label className="check">
            <input name="always" type="checkbox" /> Always allow this agent to get “{r.name}”
            without asking me
          </label>
          <small>
            {r.login
              ? 'The computer receives the item’s username and its password. Revoking cannot take back what it has read.'
              : 'The computer receives the key itself. Revoking cannot take back a key it has read.'}
          </small>
        </div>
      )}
    </>
  )
}

export function KeyAccess({
  create,
  busy,
  request,
  work,
  reload,
}: {
  create?: (category: string) => void
  busy: boolean
  request: Request
  work: (f: () => Promise<void>) => Promise<void>
  reload: () => Promise<unknown>
}) {
  const [listing, setListing] = useState<Listing>()
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  // The badge and the rest of the queue come from the workspace: it is read again when what waits here changes.
  // Share only concurrent page reads within this mounted owner's queue.
  const readPage = useMemo<Request>(() => {
    const pending = new Map<string, Promise<any>>()
    return (path, body, method, tag) => {
      const key = JSON.stringify([path, tag])
      const current = pending.get(key)
      if (current) return current
      const read = request(path, body, method, tag).finally(() => pending.delete(key))
      pending.set(key, read)
      return read
    }
  }, [request])
  const queueTag = useRef<string>(undefined)
  const generation = useRef(0)
  const shown = useRef<string>(undefined),
    again = useRef(reload)
  again.current = reload
  const read = useCallback(() => {
    const current = ++generation.current
    return request('admin/secret-access?view=queue', undefined, 'GET', queueTag.current).then(
      (l: Listing | null) => {
        if (current !== generation.current) return
        setProblem('')
        if (!l) return
        queueTag.current = l.tag
        const now = l.requests
          .filter((r) => r.state === 'waiting')
          .map((r) => r.id)
          .join()
        if (shown.current !== undefined && shown.current !== now) again.current()
        shown.current = now
        setListing(l)
        setProblem('')
      },
      (e: Error) => {
        if (current === generation.current) setProblem(e.message)
      },
    )
  }, [request])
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
  const signing = listing.items.filter((i) => i.release_rules)
  const waiting = listing.requests.filter((r) => r.state === 'waiting'),
    live = listing.requests.filter((r) => r.state === 'approved')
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
              const selected = f.get('item')
              if (!selected || typeof selected !== 'string') return
              const [item_id, expected_version, expected_category] = JSON.parse(selected)
              act('admin/secret-access/' + r.id + '/approve', {
                item_id,
                expected_version,
                expected_category,
                hours: Number(f.get('hours')),
                shown_purpose: r.purpose,
                shown_login: r.login,
                always: f.get('always') === 'on',
              })
            }}
          >
            <strong>
              {r.agent} asks for {r.login ? 'the login ' : ''}“{r.name}”
            </strong>
            <small>
              On computer “{r.host.label || r.host.id}” · agent key fingerprint{' '}
              <code>{r.key_fingerprint}</code> · its purpose: {r.purpose}
            </small>
            <ItemPicker request={readPage} r={r} create={create} />
            <div className="actions">
              <button disabled={busy} type="submit">
                Approve
              </button>
              <button
                disabled={busy}
                type="button"
                onClick={() => act('admin/secret-access/' + r.id + '/deny', {})}
              >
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
              “{r.name}” on “{r.host.label || r.host.id}”{r.login ? ' · username and password' : ''}{' '}
              · ends {r.expires_at && when(r.expires_at)} ·{' '}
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
      {(listing.rules.length > 0 || signing.length > 0) && (
        <details>
          <summary>
            Standing rules ({listing.rules.length + signing.length}){' '}
            <small>Give new ones from the item.</small>
          </summary>
          {listing.rules.length > 0 && <h2>Allowed without asking</h2>}
          {listing.rules.map((rule) => (
            <article key={rule.id}>
              <div className="grow">
                <strong>
                  {rule.agent} may get “{rule.name}”{rule.login ? ' with its username' : ''}
                </strong>
                <small>
                  {rule.item?.title ?? 'Item deleted'} · computer “{rule.host.label || rule.host.id}
                  ” · agent key <code>{rule.key_fingerprint}</code> · up to {rule.hours} hours at a
                  time
                  {rule.until ? ' · rule ends ' + when(rule.until) : ''}
                </small>
              </div>
              <button
                disabled={busy}
                onClick={() =>
                  act('admin/secret-rules/' + rule.id + '?revoke=true', undefined, 'DELETE')
                }
              >
                Remove and revoke
              </button>
            </article>
          ))}
          {signing.length > 0 && <h2>Release signing keys</h2>}
          {signing.map((i) => (
            <article key={i.id}>
              <div className="grow">
                <strong>{i.title}</strong>
                <small>
                  Only {i.release_rules!.agent} on “
                  {i.release_rules!.host.label || 'a removed computer'}” (agent key{' '}
                  <code>{i.release_rules!.key_fingerprint}</code>) · asks every time · one use,
                  within 10 minutes
                  {i.release_rules!.signer ? ' · signs here, the signing key is never sent' : ''}
                </small>
              </div>
              <button
                disabled={busy}
                onClick={() => act('admin/secret-items/' + i.id + '/rules', undefined, 'DELETE')}
              >
                Remove signing rules
              </button>
            </article>
          ))}
        </details>
      )}
    </section>
  )
}
