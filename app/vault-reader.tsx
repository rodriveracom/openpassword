'use client'
import { useEffect, useRef, useState } from 'react'
import { CopyableValue } from './copyable'
import { itemReference } from './item-reference'
import { templates, revealedSecrets } from './item-templates'
import { ItemMark } from './item-mark'
import { ItemAccess } from './item-access'
import { isAccount } from './accounts'
import type { Connection } from './console/types'
import { HttpApiDetail, HttpApiRow, NewHttpApi, isApi, newApi, useHttpApis } from './http-apis'
import { ServiceDetail, ServiceRow, isService, useServices, type Agent } from './services'
import { PrivateDetail, PrivateRow, PrivateUnlock, go, newPrivate, privatePrefix } from './private-items'
import { usePrivateSession } from './private-session'
import {
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  History,
  KeyRound,
  LockKeyhole,
  MoreHorizontal,
  Plus,
  Search,
  Shield,
  UserRound,
} from 'lucide-react'

type Item = {
  id: string
  title: string
  username: string
  updated: number
  version?: number
  category?: string
  tags?: string[]
  fields?: { label: string; value: string }[]
  secret_fields?: string[]
}
type Listing = { rows: Item[]; page: number; total: number }
type Audit = { id: number; action: string; at: number }
type Request = (path: string, body?: unknown, method?: string) => Promise<any>
type Props = {
  relationships: (item: Item) => React.ReactNode
  // Agent access that a connected computer holds: who can be given a connected service's tools.
  agents: Agent[]
  // Provider accounts are listed with the items and opened like them.
  accounts: Connection[]
  accountSearchText: (account: Connection) => string
  accountRow: (c: Connection, current: boolean) => React.ReactNode
  accountPage: (c: Connection) => React.ReactNode
  // Something waiting on a connected service was answered here.
  answered: (said: string) => Promise<unknown>
  path: string
  workspace: string
  role: string
  revision: number
  request: Request
  open: (modal: string, id?: string) => void
  // Where a private item can be delegated to.
  providers: Record<string, { name: string }>
}
function CopyReference({
  title,
  id,
  workspace,
  className = 'copyRef',
}: {
  title: string
  id: string
  workspace: string
  className?: string
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const button = (
    <button
      type="button"
      className={className}
      aria-label={'Copy reference for ' + title}
      onClick={() => {
        if (!navigator.clipboard?.writeText) return setState('failed')
        navigator.clipboard.writeText(itemReference(title, id, workspace)).then(
          () => setState('copied'),
          () => setState('failed'),
        )
        setTimeout(() => setState('idle'), 2000)
      }}
    >
      {/* In the list the row has room for an icon only; the label above still names it. */}
      {className === 'copyRef' && state === 'idle' ? (
        <Copy size={15} aria-hidden="true" />
      ) : state === 'copied' ? (
        'Copied'
      ) : state === 'failed' ? (
        'Copy failed'
      ) : (
        'Copy reference'
      )}
    </button>
  )
  // The list row has no room for the text; the item's own page shows it for copying by hand.
  return state === 'failed' && className !== 'copyRef' ? (
    <CopyableValue value={itemReference(title, id, workspace)} what="the item reference" />
  ) : (
    button
  )
}
const typeOf = (category?: string) => templates.find((t) => t.category === category)
// Whether the vault shows one pane at a time (the stylesheet's 900px rule).
const narrow = () =>
  typeof window !== 'undefined' && window.matchMedia('(max-width: 900px)').matches
function when(at: number) {
  const d = new Date(at),
    now = new Date()
  if (d.toDateString() !== now.toDateString())
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
  const mins = Math.max(0, Math.floor((now.getTime() - at) / 60000))
  return mins === 0 ? 'Just now' : mins < 60 ? mins + ' min ago' : Math.floor(mins / 60) + ' hr ago'
}
function Time({ at }: { at: number }) {
  return (
    <time dateTime={new Date(at).toISOString()} title={new Date(at).toISOString()}>
      {when(at)}
    </time>
  )
}
function Notice({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div className="vaultNotice" role="alert">
      <Shield />
      <h2>{message}</h2>
      {retry && <button onClick={retry}>Try again</button>}
    </div>
  )
}
export function VaultReader({
  path,
  workspace,
  role,
  revision,
  request,
  open,
  relationships,
  agents,
  accounts,
  accountSearchText,
  accountRow,
  accountPage,
  answered,
  providers,
}: Props) {
  const [, , id, section] = path.split('/')
  // Which vault is listed: everything, what agents can be given, or what only this person can open.
  const [scope, setScope] = useState<'all' | 'agent' | 'private'>('all')
  const secrets = usePrivateSession(request, true)
  const [category, setCategory] = useState(''),
    [q, Q] = useState(''),
    [page, P] = useState(1),
    [list, L] = useState<Listing>(),
    [error, E] = useState(''),
    [attempt, A] = useState(0)
  const search = useRef<HTMLInputElement>(null),
    opener = useRef('')
  const writable = role !== 'viewer'
  const services = useServices(request, role === 'owner', revision)
  const apis = useHttpApis(request, role === 'owner', revision)
  const agentSide = scope !== 'private'
  // Private items have a name and a value, no category.
  const mine =
    scope !== 'agent' && category === ''
      ? secrets.items.filter((i) => i.title.toLowerCase().includes(q.toLowerCase()))
      : []
  const listed =
    agentSide && (category === '' || category === 'provider_account')
      ? accounts.filter((c) => accountSearchText(c).toLowerCase().includes(q.toLowerCase()))
      : []
  const connected =
    agentSide && (category === '' || category === 'connected_service')
      ? (services.servers ?? []).filter((s) => (s.label + ' ' + s.url).toLowerCase().includes(q.toLowerCase()))
      : []
  const httpApis =
    agentSide && (category === '' || category === 'http_api')
      ? (apis.apis ?? []).filter((a) => (a.label + ' ' + a.origin).toLowerCase().includes(q.toLowerCase()))
      : []
  // Services, APIs and provider accounts are not stored items, so their categories ask the item list for nothing.
  const apart = ['connected_service', 'http_api', 'provider_account'].includes(category)
  const stored = apart || !agentSide ? 0 : (list?.total ?? 0)
  const shownCount = httpApis.length + connected.length + listed.length + mine.length + stored
  const account = id && isAccount(id) ? accounts.find((c) => c.id === id) : undefined
  const service = id && isService(id) ? services.servers?.find((s) => s.id === id) : undefined
  useEffect(() => {
    let active = true
    E('')
    if (['connected_service', 'http_api', 'provider_account'].includes(category)) {
      L({ rows: [], page: 1, total: 0 })
      return
    }
    const timer = setTimeout(
      () => {
        request(
          'admin/items?q=' +
            encodeURIComponent(q) +
            '&page=' +
            page +
            (category ? '&category=' + category : ''),
        )
          .then((data) => {
            if (active) L(data)
          })
          .catch((e) => {
            if (active) {
              E(e.message)
              L(undefined)
            }
          })
      },
      q ? 120 : 0,
    )
    return () => {
      clearTimeout(timer)
      active = false
    }
  }, [q, page, category, revision, attempt, request])
  // The row that opened the item gets focus back when the list returns on a narrow screen, and the row of the chosen item is
  // kept in view in the scrolling list.
  useEffect(() => {
    if (id) {
      opener.current = id
      document.getElementById('row-' + id)?.scrollIntoView({ block: 'nearest' })
    } else if (opener.current && narrow()) {
      document.getElementById('row-' + opener.current)?.focus({ preventScroll: false })
      opener.current = ''
    }
  }, [id, list])
  // Two panes, as in a password manager: the list stays where it is and the chosen item opens beside it. On a narrow
  // screen one pane shows at a time: the item once one is chosen, else the list.
  return (
    <div className={'vaultSplit' + (id ? ' hasItem' : '')}>
      <div className="vaultList">
        <div className="listHeader">
          <div>
            <h1>Vault items</h1>
          </div>
          {/* A viewer adds only to their own private vault. */}
          <button
            className="primary"
            onClick={() => (writable && scope !== 'private' ? open('item') : go('/vault/' + newPrivate))}
          >
            <Plus size={17} /> New item
          </button>
        </div>
        <div className="vaultFilter">
          <select
            aria-label="Vault"
            value={scope}
            onChange={(e) => {
              setScope(e.target.value as typeof scope)
              // Private items have no category, so one left chosen would hide them all.
              if (e.target.value === 'private') setCategory('')
              P(1)
            }}
          >
            <option value="all">All vaults</option>
            <option value="agent">Agent vault</option>
            <option value="private">Private vault</option>
          </select>
          <select
            aria-label="Category"
            value={category}
            disabled={scope === 'private'}
            onChange={(e) => {
              setCategory(e.target.value)
              P(1)
              L(undefined)
            }}
          >
            <option value="">All categories</option>
            {templates.map((t) => (
              <option key={t.category} value={t.category}>
                {t.name}
              </option>
            ))}
            <option value="password">Password</option>
            <option value="provider_account">Provider account</option>
            {role === 'owner' && <option value="connected_service">Connected service</option>}
            {role === 'owner' && <option value="http_api">HTTP API</option>}
          </select>
        </div>
        <section className="directory" aria-label="Vault directory">
          <div className="directoryTools">
            <label className="find">
              <Search size={18} />
              <input
                ref={search}
                aria-label="Search vault items"
                placeholder="Search by item or account"
                maxLength={256}
                value={q}
                onChange={(e) => {
                  Q(e.target.value)
                  P(1)
                  L(undefined)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown' || e.key === 'Enter') {
                    e.preventDefault()
                    document.querySelector<HTMLAnchorElement>('.vaultRow')?.focus()
                  }
                }}
              />
              {q ? (
                <button
                  className="clearFilter"
                  aria-label="Clear vault search"
                  onClick={() => {
                    Q('')
                    P(1)
                    search.current?.focus()
                  }}
                >
                  ×
                </button>
              ) : (
                <kbd>/</kbd>
              )}
            </label>
            <span aria-live="polite">
              {list && shownCount.toLocaleString() + ' ' + (shownCount === 1 ? 'item' : 'items')}
            </span>
          </div>
          {/* A locked private item asks in its own pane. */}
          {scope !== 'agent' && (secrets.key || !id?.startsWith(privatePrefix)) && (
            <PrivateUnlock vault={secrets} request={request} />
          )}
          {page === 1 && mine.map((i) => <PrivateRow key={i.id} item={i} current={privatePrefix + i.id === id} />)}
          {services.error && <p role="alert">{services.error}</p>}
          {page === 1 && connected.map((s) => (
            <ServiceRow key={s.id} service={s} current={s.id === id} />
          ))}
          {apis.error && <p role="alert">{apis.error}</p>}
          {page === 1 && httpApis.map((a) => (
            <HttpApiRow key={a.id} api={a} current={a.id === id} />
          ))}
          {page === 1 && listed.map((c) => (
            <div key={c.id}>{accountRow(c, c.id === id)}</div>
          ))}
          {!agentSide ? (
            secrets.key && !mine.length ? <p className="vaultNotice">{q ? 'No matching items' : 'No private items yet.'}</p> : null
          ) : error ? (
            <Notice message={error} retry={() => A(attempt + 1)} />
          ) : !list ? (
            <p className="vaultNotice" role="status">
              Loading items…
            </p>
          ) : apart || !agentSide ? null : !list.total && !connected.length && !httpApis.length && !listed.length && !mine.length ? (
            <div className="vaultNotice">
              <img width="72" src="/brand/mator-searching.webp" alt="" />
              <h2>{q ? 'No matching items' : 'Your vault is ready'}</h2>
              <p>
                {q
                  ? 'Try another item name or account.'
                  : 'Shared logins and notes will appear here.'}
              </p>
              {q && (
                <button
                  onClick={() => {
                    Q('')
                    P(1)
                  }}
                >
                  Clear search
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="listLabels">
                <span>Item / account</span>
                <span>Last changed</span>
              </div>
              {list.rows.map((i) => (
                <div className="vaultRowWrap" key={i.id}>
                  <a
                    id={'row-' + i.id}
                    className="vaultRow"
                    aria-current={i.id === id ? 'page' : undefined}
                    href={'/vault/' + i.id}
                    onKeyDown={(e) => {
                      const next =
                        e.key === 'ArrowDown'
                          ? e.currentTarget.parentElement?.nextElementSibling?.querySelector('a')
                          : e.key === 'ArrowUp'
                            ? e.currentTarget.parentElement?.previousElementSibling?.querySelector(
                                'a',
                              )
                            : null
                      if (next instanceof HTMLAnchorElement) {
                        e.preventDefault()
                        next.focus()
                      }
                    }}
                    onClick={(e) => {
                      if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
                      e.preventDefault()
                      history.pushState(null, '', e.currentTarget.href)
                    }}
                  >
                    <ItemMark id={i.id} />
                    <span className="rowText">
                      <strong>{i.title}</strong>
                      <small>
                        {i.username || workspace}
                        {scope === 'all' && secrets.key && <span className="tag">Agents</span>}
                      </small>
                    </span>
                    <Time at={i.updated} />
                    <ChevronRight size={17} />
                  </a>
                  <CopyReference title={i.title} id={i.id} workspace={workspace} />
                </div>
              ))}
              {list.total > 30 && (
                <div className="pager">
                  <button
                    aria-label="Previous page"
                    disabled={list.page === 1}
                    onClick={() => P(list.page - 1)}
                  >
                    <ChevronLeft />
                  </button>
                  <span>
                    Page {list.page} of {Math.ceil(list.total / 30)}
                  </span>
                  <button
                    aria-label="Next page"
                    disabled={list.page * 30 >= list.total}
                    onClick={() => P(list.page + 1)}
                  >
                    <ChevronRight />
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      </div>
      <div className="vaultPane">
        {id?.startsWith(privatePrefix) ? (
          <PrivateDetail key={id} vault={secrets} id={id} request={request} providers={providers} delegated={() => answered('')} />
        ) : id && isAccount(id) ? (
          account ? (
            <div key={id}>{accountPage(account)}</div>
          ) : (
            <p role="status">This account is not here.</p>
          )
        ) : id && isApi(id) ? (
          role !== 'owner' ? (
            <p role="status">Only an owner can see HTTP APIs.</p>
          ) : id === newApi ? (
            <NewHttpApi request={request} reload={apis.load} />
          ) : apis.apis?.some((a) => a.id === id) ? (
            <HttpApiDetail key={id} api={apis.apis.find((a) => a.id === id)!} agents={agents} request={request} reload={apis.load} />
          ) : (
            <p role="status">{apis.apis ? 'This API is not here.' : 'Loading…'}</p>
          )
        ) : id && isService(id) ? (
          service ? (
            <ServiceDetail
              key={id}
              service={service}
              agents={agents}
              request={request}
              reload={services.load}
              reference={itemReference(service.label, service.id, workspace)}
              answered={answered}
              actions={<CopyReference title={service.label} id={service.id} workspace={workspace} className="itemRef" />}
            />
          ) : (
            <p role="status">{services.servers ? 'This service is not here.' : 'Loading…'}</p>
          )
        ) : id ? (
          <Detail
            key={id + '/' + section}
            {...{ id, workspace, writable, request, open, relationships }}
            owner={role === 'owner'}
            audit={section === 'history'}
          />
        ) : (
          <div className="paneEmpty">
            <KeyRound size={34} />
            <p>Select an item to see its fields.</p>
          </div>
        )}
      </div>
    </div>
  )
}
type Version = { version: number; title: string; username: string; at: number; current?: boolean }
// Fixing a typo in place: the form starts from the stored value (reading it is recorded like any reveal), saving makes
// a new version, and any earlier version can be brought back, so nothing is lost by an edit.
function EditItem({
  item,
  request,
  changed,
}: {
  item: Item
  request: Request
  changed: () => void
}) {
  type Row = { label: string; value: string; secret: boolean }
  const empty = { title: '', username: '', value: '', tags: '', fields: [] as Row[] }
  const [editing, setEditing] = useState(false),
    [form, setForm] = useState(empty),
    // What the form started from, so only a field that was changed is sent: a metadata-only edit never resends the value.
    [start, setStart] = useState(empty),
    [versions, setVersions] = useState<Version[]>([]),
    [note, setNote] = useState(''),
    [busy, setBusy] = useState(false)
  const loadVersions = () =>
    request('admin/items/' + item.id + '/versions').then(setVersions, () => {})
  useEffect(() => {
    void loadVersions()
  }, [item.id, item.version])
  async function begin() {
    setBusy(true)
    setNote('')
    try {
      const { value, fields } = await request('admin/items/' + item.id + '/reveal', {})
      const begun = {
        title: item.title,
        username: item.username,
        value,
        tags: (item.tags ?? []).join(', '),
        fields: (fields ?? []) as Row[],
      }
      setStart(begun)
      setForm(begun)
      setEditing(true)
    } catch (e) {
      setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  async function run(path: string, body: object, done: string) {
    setBusy(true)
    setNote('')
    try {
      await request('admin/items/' + item.id + path, { expected_version: item.version, ...body })
      setEditing(false)
      setForm(empty)
      setStart(empty)
      setNote(done)
      changed()
    } catch (e) {
      setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="recordContext" aria-label="Edit and versions">
      {editing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            const changes = {
              ...(form.title !== start.title && { title: form.title }),
              ...(form.username !== start.username && { username: form.username }),
              ...(form.value !== start.value && { value: form.value }),
              ...(form.tags !== start.tags && {
                tags: form.tags
                  .split(',')
                  .map((t) => t.trim())
                  .filter(Boolean),
              }),
              ...(JSON.stringify(form.fields) !== JSON.stringify(start.fields) && {
                fields: form.fields.filter((f) => f.label.trim() !== '' && f.value !== ''),
              }),
            }
            if (!Object.keys(changes).length) {
              setEditing(false)
              setForm(empty)
              setStart(empty)
              setNote('Nothing was changed')
              return
            }
            void run('', changes, 'Saved as a new version')
          }}
        >
          <label>
            Title
            <input
              value={form.title}
              maxLength={200}
              required
              onChange={(e) => setForm({ ...form, title: e.target.value })}
            />
          </label>
          <label>
            Username
            <input
              value={form.username}
              maxLength={500}
              onChange={(e) => setForm({ ...form, username: e.target.value })}
            />
          </label>
          <label>
            Stored value
            <textarea
              rows={4}
              autoComplete="off"
              spellCheck={false}
              value={form.value}
              required
              onChange={(e) => setForm({ ...form, value: e.target.value })}
            />
          </label>
          {form.fields.map((f, i) => (
            <fieldset key={i} className="extraField">
              <input
                aria-label="Field name"
                value={f.label}
                maxLength={100}
                onChange={(e) =>
                  setForm({
                    ...form,
                    fields: form.fields.map((x, j) =>
                      j === i ? { ...x, label: e.target.value } : x,
                    ),
                  })
                }
              />
              <input
                aria-label={'Value of ' + f.label}
                autoComplete="off"
                value={f.value}
                onChange={(e) =>
                  setForm({
                    ...form,
                    fields: form.fields.map((x, j) =>
                      j === i ? { ...x, value: e.target.value } : x,
                    ),
                  })
                }
              />
              <label className="inline">
                <input
                  type="checkbox"
                  checked={f.secret}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      fields: form.fields.map((x, j) =>
                        j === i ? { ...x, secret: e.target.checked } : x,
                      ),
                    })
                  }
                />{' '}
                secret
              </label>
              <button
                type="button"
                aria-label={'Remove ' + f.label}
                onClick={() => setForm({ ...form, fields: form.fields.filter((_, j) => j !== i) })}
              >
                ×
              </button>
            </fieldset>
          ))}
          <button
            type="button"
            className="quietLink"
            onClick={() =>
              setForm({
                ...form,
                fields: [...form.fields, { label: '', value: '', secret: false }],
              })
            }
          >
            + add another field
          </button>
          <label>
            Tags
            <input
              value={form.tags}
              placeholder="comma, separated"
              onChange={(e) => setForm({ ...form, tags: e.target.value })}
            />
          </label>
          <small>Title, tag and public field edits keep access. Changing the username, secret, secret fields or category revokes active key access and standing rules.</small>
          <div className="fieldActions">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setEditing(false)
                setForm(empty)
                setStart(empty)
              }}
            >
              Cancel
            </button>
            <button disabled={busy}>Save as new version</button>
          </div>
        </form>
      ) : (
        <button disabled={busy} onClick={() => void begin()}>
          Edit item
        </button>
      )}
      <span role="status">{note}</span>
      {versions.length > 1 && (
        <details>
          <summary>Version history ({versions.length})</summary>
          <p>Restoring revokes active key access and standing rules for this item.</p>
          <ul>
            {versions.map((v) => (
              <li key={v.version}>
                Version {v.version} · <Time at={v.at} />
                {v.current ? (
                  ' · current'
                ) : (
                  <button
                    disabled={busy}
                    onClick={() =>
                      void run('/restore', { version: v.version }, 'Restored as a new version')
                    }
                  >
                    Restore
                  </button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}

function Detail({
  id,
  workspace,
  writable,
  request,
  open,
  audit,
  relationships,
  owner,
}: {
  owner: boolean
  relationships: Props['relationships']
  id: string
  workspace: string
  writable: boolean
  request: Request
  open: Props['open']
  audit: boolean
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const [item, I] = useState<Item>(),
    [events, H] = useState<Audit[]>([]),
    [before, B] = useState<number[]>(() => {
      const n = Number(new URLSearchParams(location.search).get('before'))
      return Number.isSafeInteger(n) && n > 0 ? [n] : []
    }),
    [error, E] = useState(''),
    [value, V] = useState<string | null>(null),
    [msg, M] = useState(''),
    [busy, S] = useState(false),
    [reload, setReload] = useState(0),
    // The item's further fields as the last reveal gave them; gone whenever the stored value is hidden.
    [opened, setOpened] = useState<{ label: string; value: string; secret?: boolean }[]>([])
  const epoch = useRef(0)
  useEffect(() => {
    let active = true
    const cursor = before.at(-1)
    Promise.all([
      request('admin/items/' + id),
      audit ? request('admin/items/' + id + '/history' + (cursor ? '?before=' + cursor : '')) : [],
    ])
      .then(([item, events]) => {
        if (active) {
          I(item)
          H(events)
        }
      })
      .catch((e) => {
        if (active) E(e.message)
      })
    return () => {
      active = false
    }
  }, [id, audit, before, request, reload])
  useEffect(() => {
    const hide = () => {
      epoch.current++
      V(null)
      M('')
      S(false)
    }
    const visibility = () => {
      if (document.hidden) hide()
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', hide)
    return () => {
      epoch.current++
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', hide)
    }
  }, [])
  useEffect(() => {
    if (value === null) setOpened([])
  }, [value])
  useEffect(() => {
    if (value === null) return
    const timer = setTimeout(() => V(null), 30000)
    return () => clearTimeout(timer)
  }, [value])
  async function access(copy: boolean) {
    const ticket = ++epoch.current
    S(true)
    M('')
    try {
      const result = await request('admin/items/' + id + '/reveal', {})
      if (ticket !== epoch.current) return
      if (copy) {
        await navigator.clipboard.writeText(result.value)
        if (ticket === epoch.current) M('Value copied')
      } else {
        V(result.value)
        setOpened(result.fields ?? [])
      }
    } catch (e) {
      if (ticket === epoch.current) {
        V(null)
        const failure = e as Error & { status?: number }
        if (failure.status === 401 || failure.status === 403) {
          I(undefined)
          E(failure.message)
        } else M(failure.message)
      }
    } finally {
      if (ticket === epoch.current) S(false)
    }
  }
  function auditPage(next: number[]) {
    B(next)
    const cursor = next.at(-1)
    history.replaceState(null, '', location.pathname + (cursor ? '?before=' + cursor : ''))
  }
  // On a narrow screen the item replaces the list, so focus moves to it rather than staying on a row that is no longer shown.
  useEffect(() => {
    if (item && narrow()) heading.current?.focus()
  }, [item?.id])
  const back = audit ? '/vault/' + id : '/vault'
  return (
    <div className="vaultContent reader">
      <a
        className={'backlink' + (audit ? ' keep' : '')}
        href={back}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey) return
          e.preventDefault()
          history.pushState(null, '', back)
        }}
      >
        <ArrowLeft size={16} />
        {audit ? 'Back to item' : 'Back to vault'}
      </a>
      {error ? (
        <Notice message={error} />
      ) : !item ? (
        <p role="status">Loading item…</p>
      ) : (
        <>
          <div className="vaultIntro recordHeader">
            <ItemMark id={id} />
            <div>
              <div className="vaultTab">
                <KeyRound size={16} />
                {audit ? 'Item activity' : 'Vault item'}
              </div>
              <h1 tabIndex={-1} ref={heading}>
                {item.title}
              </h1>
              <p>{workspace}</p>
            </div>
          </div>
          <CopyReference title={item.title} id={id} workspace={workspace} className="itemRef" />
          {audit ? (
            <section className="readerCard">
              <h2>Activity history</h2>
              {events.length === 0 ? (
                <p>No visible events.</p>
              ) : (
                events.slice(0, 30).map((e) => (
                  <div id={'event-' + e.id} className="field" key={e.id}>
                    <a href={'#event-' + e.id}>{e.action}</a>
                    <small>{new Date(e.at).toISOString()}</small>
                  </div>
                ))
              )}
              <div className="pager">
                {before.length > 0 && (
                  <button onClick={() => auditPage(before.slice(0, -1))}>Newer</button>
                )}
                {events.length > 30 && (
                  <button onClick={() => auditPage([...before, events[29].id])}>Older</button>
                )}
              </div>
            </section>
          ) : (
            <>
              <div className="recordLayout">
                <section className="readerCard">
                  <div className="cardTitle">
                    <h2>Credential fields</h2>
                    <LockKeyhole size={19} />
                  </div>
                  <div className="field">
                    <label>
                      <UserRound size={15} /> Account
                    </label>
                    <code>{item.username || 'No account specified'}</code>
                  </div>
                  <div className="field">
                    <label>
                      <KeyRound size={15} />{' '}
                      {typeOf(item.category)?.fields.find((f) => f.primary)?.label ??
                        'Stored value'}
                    </label>
                    <code
                      aria-label={value === null ? 'Value hidden' : 'Revealed value'}
                      className={value === null ? 'masked' : ''}
                    >
                      {value ?? '••••  ••••  ••••'}
                    </code>
                    {writable ? (
                      <div className="fieldActions">
                        <button
                          disabled={busy}
                          aria-label={value === null ? 'Reveal stored value' : 'Hide stored value'}
                          onClick={() => (value === null ? access(false) : V(null))}
                        >
                          {value === null ? <Eye size={16} /> : <EyeOff size={16} />}{' '}
                          {value === null ? 'Reveal' : 'Hide'}
                        </button>
                        <button
                          disabled={busy}
                          aria-label="Copy stored value"
                          onClick={() => access(true)}
                        >
                          <Copy size={16} />
                          Copy
                        </button>
                      </div>
                    ) : (
                      <small>Your viewer role permits access to item metadata.</small>
                    )}
                    <span role="status">{msg}</span>
                  </div>
                  {item.fields?.length || item.secret_fields?.length ? (
                    <div className="fieldList">
                      {item.fields?.map((f, i) => (
                        <div className="field" key={'v:' + i}>
                          <label>{f.label}</label>
                          {/^https?:\/\//.test(f.value) ? (
                            <a href={f.value} target="_blank" rel="noreferrer noopener">
                              {f.value}
                            </a>
                          ) : (
                            <code>{f.value}</code>
                          )}
                          <button
                            aria-label={'Copy ' + f.label}
                            onClick={() => void navigator.clipboard?.writeText(f.value)}
                          >
                            <Copy size={14} /> Copy
                          </button>
                        </div>
                      ))}
                      {item.secret_fields?.map((label, i) => {
                        const shown = revealedSecrets(item.secret_fields!, opened)?.[i]
                        return (
                          <div className="field" key={'s:' + i}>
                            <label>{label}</label>
                            <code className={shown ? '' : 'masked'}>
                              {shown ? shown.value : '••••  ••••  ••••'}
                            </code>
                            {shown && (
                              <button
                                aria-label={'Copy ' + label}
                                onClick={() => void navigator.clipboard?.writeText(shown.value)}
                              >
                                <Copy size={14} /> Copy
                              </button>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  ) : null}
                  {item.tags?.length ? (
                    <p className="tagList" aria-label="Tags">
                      {item.tags.map((t) => (
                        <span key={t} className="tag">
                          {t}
                        </span>
                      ))}
                    </p>
                  ) : null}
                </section>
                <section className="recordContext">
                  <div className="whoCanUse">
                    <h2>Who can use it</h2>
                    {relationships(item)}
                    {owner && (
                      <ItemAccess
                        itemId={id}
                        version={item.version}
                        title={item.title}
                        category={item.category}
                        request={request}
                        changed={() => setReload((n) => n + 1)}
                      />
                    )}
                  </div>
                  <div className="readerMeta">
                    <div>
                      <span>Last changed</span>
                      <Time at={item.updated} />
                    </div>
                    <div>
                      <span>Your access</span>
                      <strong>{writable ? 'Reveal and manage' : 'Metadata only'}</strong>
                    </div>
                  </div>
                  <a className="auditLink" href={'/vault/' + id + '/history'}>
                    <History size={17} />
                    Item activity
                    <ArrowRight size={17} />
                  </a>
                  {writable && (
                    <EditItem
                      item={item}
                      request={request}
                      changed={() => {
                        // The value shown before the change is no longer the stored one.
                        epoch.current++
                        V(null)
                        M('')
                        S(false)
                        setReload((n) => n + 1)
                      }}
                    />
                  )}
                  {writable && (
                    <details className="itemMenu">
                      <summary>
                        <MoreHorizontal size={16} />
                        More actions
                      </summary>
                      <button onClick={() => open('deleteItem', id)}>Delete item</button>
                    </details>
                  )}
                </section>
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}
