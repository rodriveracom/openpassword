'use client'
// One page for a grant bundle. Everything it says about the grants is read from the stored request, whose hash the
// approval sends back.
import { useEffect, useState } from 'react'
import type { BundleView } from '../contracts/console/bundle'
import type { Provider } from '../packages/connectors'
import { asksEachTime, describeAction } from './action-words'
import { dollars } from './money'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>
type Line = BundleView['manifest']['lines'][number]

const draftOperations = [
  'stored_secret.reveal',
  'loops.newsletter.create_campaign',
  'hubspot.newsletter.update_draft',
  'loops.newsletter.update_email_message',
]
const count = (n: number, word: string) => n + ' ' + word + (n === 1 ? '' : 's')
const when = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }) + ' UTC'
const day = (date: string) =>
  new Date(date + 'T00:00:00Z').toLocaleDateString('en-GB', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
const duration = (hours: number) =>
  hours % 24 === 0 ? count(hours / 24, 'day') : count(hours, 'hour')

function ends(lines: Line[]) {
  const hours = lines.map((l) => l.hours),
    least = Math.min(...hours),
    most = Math.max(...hours)
  return least === most
    ? 'all end ' + duration(most) + ' after you approve'
    : 'they end between ' + duration(least) + ' and ' + duration(most) + ' after you approve'
}

export function MayDo({ line, provider }: { line: Line; provider?: Provider }) {
  const embeddings = line.model_lease?.tariff.kind === 'embedding'
  return (
    <>
      {line.operations.map((op) => {
        const chat = op === line.provider + '.chat'
        const action = provider?.actions.find((a) => a.id === op)
        const note =
          chat && line.model_lease
            ? 'Without asking you, within this line’s limits'
            : line.draft_limit && draftOperations.includes(op)
              ? op === 'stored_secret.reveal'
                ? 'Up to ' + line.draft_limit + ' times a day, the key itself, without asking you'
                : 'Up to ' + line.draft_limit + ' unsent drafts a day without asking you'
              : action && asksEachTime(action)
                ? 'Asks you before each one'
                : ''
        return (
          <div key={op}>
            {chat && embeddings ? 'Turn text into embeddings' : describeAction(op)}
            {note && <small>{note}</small>}
          </div>
        )
      })}
    </>
  )
}

function Price({ line }: { line: Line }) {
  const t = line.model_lease?.tariff
  if (!t) return <>—</>
  return (
    <>
      {dollars(t.input)} in
      {t.output === undefined ? ', input only' : ' / ' + dollars(t.output) + ' out'}
      {t.cache_read !== undefined && <small>Cached input {dollars(t.cache_read)}</small>}
      {t.cache_write !== undefined && <small>Writing to cache {dollars(t.cache_write)}</small>}
      {t.reasoning !== undefined && <small>Reasoning {dollars(t.reasoning)}</small>}
      {t.reasoning_allowance_tokens > 0 && (
        <small>Sets aside {t.reasoning_allowance_tokens} reasoning tokens a request</small>
      )}
    </>
  )
}

function Lines({ view, providers }: { view: BundleView; providers: Record<string, Provider> }) {
  const decided = view.grants.length > 0
  return (
    <details className="bundleLines">
      <summary>Show all {count(view.manifest.lines.length, 'line')}</summary>
      <div className="tableScroll">
        <table>
          <thead>
            <tr>
              <th>Agent</th>
              <th>May do</th>
              <th>Model</th>
              <th>Requests</th>
              <th>Longest reply, tokens</th>
              <th>Limit</th>
              <th>Price per million tokens</th>
              <th>Price source and date</th>
              <th>{decided ? 'Now' : 'Lasts'}</th>
            </tr>
          </thead>
          <tbody>
            {view.manifest.lines.map((line) => {
              const lease = line.model_lease
              const grant = view.grants.find((g) => g.line === line.line)
              return (
                <tr key={line.line}>
                  <td>
                    {line.label}
                    <small>{view.providers.find((p) => p.id === line.provider)?.name}</small>
                  </td>
                  <td>
                    <MayDo line={line} provider={providers[line.provider]} />
                  </td>
                  <td>{lease?.model ?? '—'}</td>
                  <td>{lease?.calls ?? '—'}</td>
                  <td>
                    {lease && lease.tariff.kind !== 'embedding' ? (
                      <>
                        {lease.max_tokens}
                        <small>
                          If a request sets no length limit, use the agent access limit:{' '}
                          {lease.add_missing_limit ? 'yes' : 'no, it is refused'}
                        </small>
                      </>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td>{lease ? dollars(lease.tariff.budget_micro_usd) : '—'}</td>
                  <td>
                    <Price line={line} />
                  </td>
                  <td>
                    {lease ? (
                      <>
                        <a href={lease.tariff.source} target="_blank" rel="noopener noreferrer">
                          {new URL(lease.tariff.source).hostname}
                        </a>
                        <small>{day(lease.tariff.as_of)}</small>
                      </>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td>
                    {grant ? (
                      <>
                        <a href={'/agents#' + grant.grant_id}>
                          {grant.active ? 'Active' : 'Ended'}
                        </a>
                        <small>{grant.collected ? 'Collected' : 'Not collected'}</small>
                        <small>
                          {grant.account} · until {when(grant.expires_at)}
                        </small>
                      </>
                    ) : (
                      duration(line.hours)
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </details>
  )
}

export function BundlePage({
  id,
  revision,
  providers,
  busy,
  request,
  work,
  reload,
  addKey,
}: {
  id: string
  // Changes whenever the workspace is read again, for example after a service account is added from this page.
  revision: number
  providers: Record<string, Provider>
  busy: boolean
  request: Request
  work: (f: () => Promise<void>) => Promise<void>
  reload: () => Promise<unknown>
  addKey: (provider: string) => void
}) {
  const [view, setView] = useState<BundleView>()
  const [chosen, setChosen] = useState<Record<string, string>>({})
  const [stopping, setStopping] = useState(false)
  const [problem, setProblem] = useState('')
  useEffect(() => {
    let live = true
    request('admin/bundles/' + encodeURIComponent(id))
      .then((v: BundleView) => {
        if (!live) return
        setView(v)
        setProblem('')
      })
      .catch((e) => {
        if (live) setProblem((e as Error).message)
      })
    return () => {
      live = false
    }
  }, [id, revision, request])
  if (problem)
    return (
      <section className="panel bundle">
        <p role="alert">{problem}</p>
      </section>
    )
  if (!view) return <p role="status">Reading the request…</p>
  const { manifest } = view
  const lines = manifest.lines,
    total = lines.reduce((sum, l) => sum + (l.model_lease?.tariff.budget_micro_usd ?? 0), 0),
    limited = lines.filter((l) => l.model_lease).length,
    unlimited = lines.length - limited,
    agents = new Set(lines.map((l) => l.label)).size
  const chatLines = lines.filter((l) => l.model_lease && l.model_lease.tariff.kind !== 'embedding'),
    supplying = chatLines.filter((l) => l.model_lease?.add_missing_limit).length
  // The only account of a service is picked, and shown; with several the owner picks one.
  const account = (p: BundleView['providers'][number]) =>
    p.accounts.some((a) => a.id === chosen[p.id])
      ? chosen[p.id]
      : p.accounts.length === 1
        ? p.accounts[0].id
        : ''
  // What stops Approve all, in words, so the disabled button says why: a key to add or an account to choose.
  const blocking = view.providers.flatMap((p) =>
    !p.accounts.length
      ? ['you add your ' + p.name + ' key']
      : !account(p)
        ? ['you choose a ' + p.name + ' account']
        : [],
  )
  const active = view.grants.filter((g) => g.active).length,
    collected = view.grants.filter((g) => g.collected).length
  const collecting = Date.parse(manifest.expires_at) > Date.now()
  const act = (path: string, body: unknown) =>
    work(async () => {
      await request('admin/bundles/' + encodeURIComponent(id) + '/' + path, body)
      setStopping(false)
      await reload()
    })
  return (
    <>
      <div className="heading">
        <div>
          <h1>{manifest.name}</h1>
          <p>
            Asked for by the computer “{manifest.host.label}”. The name and the note are the
            requester’s words.
          </p>
        </div>
      </div>
      <section className="panel bundle">
        {manifest.note && <blockquote>{manifest.note}</blockquote>}
        <p className="bundleSummary">
          <strong>
            Agent access on {count(lines.length, 'line')} for {count(agents, 'agent')} ·{' '}
            {limited ? 'total spending limit ' + dollars(total) : 'no model spending'} ·{' '}
            {ends(lines)}
          </strong>
        </p>
        {limited > 0 && (
          <p>
            Each line has its own limit. There is no shared ceiling: {dollars(total)} is the sum of
            the {count(limited, 'limit')}.
            {unlimited > 0 &&
              ' ' +
                count(unlimited, 'other line') +
                ' cannot use a model without asking you each time.'}
          </p>
        )}
        {chatLines.length > 0 && (
          <p>
            “If a request sets no length limit, use the agent access limit” is on for {supplying} of{' '}
            {count(chatLines.length, 'model line')}.
          </p>
        )}
        {view.state === 'approved' && (
          <div role="status" className="bundleOutcome">
            <h2>
              {active === lines.length
                ? 'Agent access is active on ' + (active === 1 ? 'the line.' : 'all ' + active + ' lines.')
                : 'Agent access is still active on ' + active + ' of ' + count(lines.length, 'line') + '.'}{' '}
              Agents collect them on their own.
            </h2>
            <p>
              {collected} of {lines.length} collected so far.
              {collected < lines.length &&
                (collecting
                  ? ' The rest can be collected until ' + when(manifest.expires_at) + '.'
                  : ' The time to collect the rest ended ' +
                    when(manifest.expires_at) +
                    '. Ask the computer for a new request for those.')}
            </p>
          </div>
        )}
        {view.state === 'stopped' && (
          <div role="status" className="bundleOutcome">
            <h2>All agent access from this request is stopped.</h2>
          </div>
        )}
        {view.state === 'refused' && (
          <div role="status" className="bundleOutcome">
            <h2>You refused this request. Nothing was created.</h2>
          </div>
        )}
        {view.state === 'expired' && (
          <div role="status" className="bundleOutcome">
            <h2>This request expired. Nothing was created.</h2>
            <p>
              It ended {when(manifest.expires_at)}. Ask the computer to send it again.
            </p>
          </div>
        )}
        <Lines view={view} providers={providers} />
        <details>
          <summary>Show hash</summary>
          <p>
            SHA-256 of the stored request: <code>{view.sha256}</code>
          </p>
        </details>
        {view.state === 'open' && (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void act('approve', {
                shown_sha256: view.sha256,
                connections: Object.fromEntries(view.providers.map((p) => [p.id, account(p)])),
              })
            }}
          >
            {view.host_removed && (
              <p role="alert" id="bundle-host-removed">
                The computer that asked has been removed. Nothing here can be approved.
              </p>
            )}
            {view.providers.map((p) =>
              p.accounts.length ? (
                <label key={p.id}>
                  {p.name} service account
                  <select
                    required
                    value={account(p)}
                    onChange={(e) => setChosen({ ...chosen, [p.id]: e.target.value })}
                  >
                    <option value="">Choose an account</option>
                    {p.accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label} · {a.identity}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div key={p.id} className="bundleKey">
                  <span>{p.name}: no key added yet.</span>
                  <button type="button" onClick={() => addKey(p.id)}>
                    Add your {p.name} key
                  </button>
                </div>
              ),
            )}
            {!view.host_removed && blocking.length > 0 && (
              <p role="status" id="bundle-blocked">
                Approve all is off until {blocking.join(' and ')}.
              </p>
            )}
            <button
              className="primary"
              disabled={busy || view.host_removed || blocking.length > 0}
              aria-describedby={
                view.host_removed
                  ? 'bundle-host-removed'
                  : blocking.length
                    ? 'bundle-blocked'
                    : undefined
              }
            >
              Approve all
            </button>
            <small>
              Approval gives agent access for every line or for none. Nothing happens if you leave it: the request
              ends {when(manifest.expires_at)}.
            </small>
            <button
              type="button"
              className="quietLink"
              disabled={busy}
              onClick={() => void act('refuse', {})}
            >
              Refuse
            </button>
          </form>
        )}
        {view.state === 'approved' && active > 0 && (
          <div className="actions">
            {stopping ? (
              <>
                <span>Stop agent access on {count(active, 'line')} now? This cannot be undone.</span>
                <button disabled={busy} onClick={() => void act('stop', {})}>
                  Yes, stop them
                </button>
                <button disabled={busy} onClick={() => setStopping(false)}>
                  Keep them
                </button>
              </>
            ) : (
              <button disabled={busy} onClick={() => setStopping(true)}>
                Stop all {active}
              </button>
            )}
          </div>
        )}
      </section>
    </>
  )
}
