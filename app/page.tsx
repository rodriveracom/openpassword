'use client'
import { TeamOverview } from './team-overview'
import { ApplicationDetails } from './application-details'
import { PrivateVault } from './private-vault'
import { HostDirectory } from './host-directory'
import { CopyableValue } from './copyable'
import { usePasskey } from './passkeys-client'
import { Authentication, ConsoleLogin, Profile } from './authentication'
import { WorkspaceSwitcher } from './workspace-switcher'
import { FingerprintOffer, laterKey } from './fingerprint'
import { describeAction } from './action-words'
import { revokeGone, revokeTarget } from './revoke-target'
import { BundlePage } from './bundle-page'
import { DepositPage } from './deposit-page'
import { HostRequestPage } from './host-request-page'
import { KeyAccess } from './key-access'
import type { DepositView } from '../server/deposits'
import { budgetMicro, dollars, rateMicro } from './money'
import { resourceFields } from './resource-words'
import { ProviderDirectory } from './provider-directory'
import { Appearance } from './appearance'
import { ItemPicker } from './item-picker'
import { VaultReader } from './vault-reader'
import { ActivityFeed, watchActivity } from './activity-feed'
import { describeActivityId, requestAnchor } from './activity-names'
import { usePathname } from 'next/navigation'
import { Consumption } from './consumption'
import { ApprovalPreview } from './approval-preview'
import { grantSendLimit, templateSendAction, whatsappSendActions } from './send-limit'
import { sealInput } from './intake'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  Vault,
  Menu,
  KeyRound,
  Blocks,
  Activity,
  Unplug,
  ShieldCheck,
  ArrowUpRight,
  Search,
  Plus,
  ChevronRight,
  Building2,
  LockKeyhole,
  LogOut,
  Layers,
  Command,
  X,
  RefreshCw,
} from 'lucide-react'
import type { Provider } from '../packages/connectors'
type Connection = {
  private_source: boolean
  vault_item: { id: string; title: string } | null
  expires_at: number | null
  access_expires_at: number | null
  organization_expires_at?: number | null
  recipient_expiries: Record<string, number>
  source: string
  visibility: string
  manage: boolean
  recipients: string[]
  id: string
  provider: string
  label: string
  identity: string
  active: number
  revision: number
}
type Grant = {
  host_revoked?: number
  host?: string
  model: string | null
  add_missing_limit?: number
  id: string
  label: string
  connection_id: string
  active: number
  expires: number
  ops: string
  connected_at: number | null
}
type Approval = { id: string; actor: string; conn: string; op: string; preview: unknown }
type Workspace = {
  managed_hosts: boolean
  hosts: { id: string; label: string; expires: number; revoked: number; enrolled: number }[]
  requests: { id: string; label: string; host: string }[]
  version: string
  packaged: boolean
  directory: { id: string; label: string }[]
  operation_stops: string[]
  provider_stops: string[]
  billing: { label: string; available: number; spent: number; held: number }[]
  items: { id: string; title: string; username: string; updated: number }[]
  tenant: string
  role: string
  paused: boolean
  apps: { id: string; label: string; audience: string; active: number }[]
  members: { id: string; label: string; role: string; active: number }[]
  workspaces: { id: string; label: string }[]
  providers: Record<string, Provider>
  connections: Connection[]
  grants: Grant[]
  approvals: Approval[]
  deposits: DepositView[]
  key_requests?: unknown[]
  events: { action: string; subject: string; at: number; actor: string }[]
}
const tabs = [
  ['Team overview', Building2],
  ['Vault items', LockKeyhole],
  ['Private vault', LockKeyhole],
  ['Connections', Vault],
  ['Integrations', Blocks],
  ['Agent access', KeyRound],
  ['Approvals', ShieldCheck],
  ['Consumption', Activity],
  ['Activity', Activity],
  ['Workspace', Building2],
] as const
type Tab = (typeof tabs)[number][0]
const paths: Record<Tab, string> = {
  'Team overview': '/team',
  Connections: '/connections',
  Integrations: '/integrations',
  'Agent access': '/agent-access',
  Approvals: '/approvals',
  Consumption: '/consumption',
  Activity: '/activity',
  'Vault items': '/vault',
  'Private vault': '/private-vault',
  Workspace: '/workspace',
}
const stamp = (n: number) => new Date(n).toLocaleString()
// These may be allowed a number of unsent drafts a day without asking.
const draftActions = [
  'loops.newsletter.create_campaign',
  'loops.newsletter.update_email_message',
  'hubspot.newsletter.update_draft',
]
// What a Google connection may ask Google for (server/oauth.ts oauthConfig.scope), in the order the form offers them.
const googleScopes = [
  'drive.readonly',
  'drive.file',
  'documents',
  'presentations',
  'calendar.events',
  'gmail.readonly',
  'spreadsheets',
  'calendar.readonly',
  'youtube.readonly',
  'youtube.upload',
  'youtube',
]
// What the person is told about waiting for their approval. Reading never waits, and the two TikTok calls only read.
const readsOnly = (a: { id: string; method: string }) =>
  a.method === 'GET' || ['tiktok.status', 'tiktok.creator_info'].includes(a.id)
// The same operations the server accepts a number of calls for.
const budgetActions = ['gemini.image.generate', 'gemini.image.edit', 'stored_secret.reveal']
function approvalWords(a: { id: string; method: string }, owner: boolean) {
  if (readsOnly(a)) return ''
  if (a.id.endsWith('.chat')) return 'Asks you before each one, unless you name a model below · '
  if (owner && budgetActions.includes(a.id))
    return 'Asks you before each one, unless you allow a number of calls below · '
  if (owner && draftActions.includes(a.id))
    return 'Asks you before each one, unless you allow unsent drafts below · '
  return 'Asks you before each one · '
}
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
async function request(path: string, body?: unknown, method = body ? 'POST' : 'GET'): Promise<any> {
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
    // Without a key a request is sent once: a late repeat of a workspace switch could undo a newer one.
    retried(!!key, () =>
      fetch('/api/' + path, {
        method,
        cache: 'no-store',
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(key ? { 'Idempotency-Key': key } : {}),
          ...(proof ? { 'OpenPassword-Approval': proof } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    )
  let r = await send(),
    data = await r.json()
  if (r.status === 428 && data.approval) {
    const { id, options } = data.approval
    const response = await usePasskey(options)
    const a = await request('profile/passkeys/approve', { id, response })
    r = await send(a.proof)
    data = await r.json()
  }
  if (!r.ok) throw Object.assign(Error(data.detail || 'Request failed'), { status: r.status })
  return data
}
function ExpiryField({
  label,
  name,
  initial,
}: {
  label: string
  name: string
  initial?: number | null
}) {
  const format = (value: number) => new Date(value).toISOString().slice(0, -1)
  const [value, setValue] = useState(initial ? format(initial) : '')
  return (
    <div>
      <label>
        {label}, UTC (Optional)
        <input
          type="datetime-local"
          step="any"
          name={name}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      <button type="button" onClick={() => setValue(format(Date.now() + 7 * 86400000))}>
        In 7 days
      </button>
      {value && (
        <button type="button" onClick={() => setValue('')}>
          No expiry
        </button>
      )}
    </div>
  )
}
function readApplications() {
  return request('admin/apps')
}
function Brand() {
  return (
    <div className="brand">
      <span>
        <Vault size={26} />
      </span>
      OpenPassword
    </div>
  )
}
export default function Page() {
  const pathname = usePathname()
  const [navigation, setNavigation] = useState(false)
  const [applicationDetail, setApplicationDetail] = useState<{ tenant: string; id: string } | null>(
    null,
  )
  const [w, W] = useState<Workspace | null>(null)
  const bundle = pathname.startsWith('/bundles/') ? pathname.slice('/bundles/'.length) : ''
  const deposit = pathname.startsWith('/deposits/') ? pathname.slice('/deposits/'.length) : ''
  // The approval an agent's approval_url points at; shown first and marked in the queue.
  const linked = pathname.startsWith('/approvals/') ? pathname.slice('/approvals/'.length) : ''
  const hostRequest = pathname.startsWith('/computers/approve/')
    ? pathname.slice('/computers/approve/'.length)
    : ''
  const tab =
    pathname === '/' ||
    pathname.startsWith('/vault/') ||
    (pathname === '/team' && w && w.role !== 'owner')
      ? 'Vault items'
      : (tabs.find(([t]) => paths[t] === pathname)?.[0] ??
        (hostRequest
          ? 'Workspace'
          : pathname === '/device' || bundle
            ? 'Agent access'
            : pathname.startsWith('/approvals/') || deposit
              ? 'Approvals'
              : 'Connections'))
  const [busy, B] = useState(false),
    [err, E] = useState(''),
    [q, Q] = useState(''),
    [modal, M] = useState(''),
    [selected, S] = useState(''),
    [grantId, G] = useState(''),
    [tokens, K] = useState(''),
    // The agent request chosen from the pinned list on /activity, preselected in Give access.
    [asked, AQ] = useState(''),
    // Said on Activity once an agent's request is approved, so the owner sees it worked.
    [said, setSaid] = useState({ tenant: '', text: '' }),
    // The approval whose Deny was pressed once and now asks to be confirmed.
    [denying, DN] = useState(''),
    // The linked approval is scrolled to once, not again on every live refresh.
    scrolled = useRef(''),
    [checked, C] = useState<string[]>([])
  // What was just done is shown only in the workspace it was done in, from the first render of another one.
  const given = said.tenant === w?.tenant ? said.text : ''
  // A caller that ran before this page had a workspace names the one it just read.
  const GV = (text: string, tenant = w?.tenant ?? '') => setSaid({ tenant, text })
  const [sourceItem, setSourceItem] = useState<{ id: string; title: string } | null>(null)
  const dialog = useRef<HTMLDialogElement>(null),
    search = useRef<HTMLInputElement>(null)
  const [revision, R] = useState(0)
  async function load() {
    const data = await request('admin/workspace?items=paged')
    W(data)
    R((r) => r + 1)
    return data as Workspace
  }
  useEffect(() => {
    load()
      .then((data) => {
        // Activity is the owner's home: what waits for them is pinned there.
        if (data.role === 'owner' && location.pathname === '/' && !location.search)
          history.replaceState(null, '', '/activity')
        // Back from Google: say which connection this was, then drop the marker from the address.
        const back = new URLSearchParams(location.search),
          joined = back.get('connected') || back.get('reconnected') || back.get('other_account'),
          c = joined && data.connections.find((x) => x.id === joined)
        if (c) {
          if (back.has('other_account'))
            E(
              `Google signed in as ${back.get('signed_in_as')}, but ${c.label} is ${c.identity}. Choose Reconnect again and pick ${c.identity} at Google; nothing was changed.`,
            )
          else
            GV(
              back.has('reconnected')
                ? `${c.label} (${c.identity}) is reconnected. Agent access on it keeps working.`
                : `${c.label} (${c.identity}) is connected. Give an agent access to it from here.`,
              data.tenant,
            )
          history.replaceState(null, '', location.pathname)
        }
      })
      .catch((e) => {
        if (e.status !== 401) E(e.message)
      })
    if (new URLSearchParams(location.search).has('signin')) {
      history.replaceState(null, '', '/workspace' + location.search)
      if (location.search.includes('signin=failed'))
        E('Social sign-in failed. Check the callback URL and try linking again.')
    }
  }, [])
  // What waits for the owner is read again while /approvals or /activity is on screen, so a new request appears
  // without a reload. An event is not enough: one made while the activity feed was connecting is already in its
  // first page, and a request expires without one.
  const signedIn = !!w
  useEffect(() => {
    if (!signedIn || (pathname !== '/approvals' && pathname !== '/activity')) return
    const timer = setInterval(() => {
      if (!document.hidden) load().catch(() => {})
    }, 3000)
    return () => clearInterval(timer)
  }, [signedIn, pathname])
  useEffect(() => {
    if (w && location.hash) {
      const target = document.getElementById(location.hash.slice(1))
      target?.focus()
      target?.scrollIntoView({ block: 'center' })
    }
  }, [w, pathname])
  useEffect(() => {
    if (modal) dialog.current?.showModal()
    else dialog.current?.close()
  }, [modal])
  useEffect(() => {
    const locked = (e: StorageEvent) => {
      if (e.key === 'openpassword.lock') {
        W(null)
        close()
      }
    }
    window.addEventListener('storage', locked)
    function key(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault()
        search.current?.focus()
      }
    }
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('keydown', key)
      window.removeEventListener('storage', locked)
    }
  }, [])
  // Off the Activity tab the page still follows activity, so the waiting-request badge on every page updates
  // within seconds; a burst of events refreshes the workspace once. The Activity tab's own feed does this there.
  // A refresh that fails is tried again, since the feed has moved past its events and will not announce them twice.
  const following = !!w && w.role !== 'viewer' && tab !== 'Activity'
  useEffect(() => {
    if (!following) return
    const controller = new AbortController()
    let pending: ReturnType<typeof setTimeout> | undefined
    controller.signal.addEventListener('abort', () => clearTimeout(pending))
    const refresh = (delay: number) => {
      if (pending || controller.signal.aborted) return
      pending = setTimeout(() => {
        pending = undefined
        void load().catch(() => refresh(3000))
      }, delay)
    }
    // The first page also refreshes once: a request made between loading the page and connecting is not missed.
    watchActivity(controller.signal, (rows, first) => {
      if (first || rows.length) refresh(300)
    })
    return () => controller.abort()
  }, [following, w?.tenant])
  // A request expires without an event, so while the badge counts one there the workspace is also read on a timer.
  const counting = following && pathname !== '/approvals' && !!w?.requests.length
  useEffect(() => {
    if (!counting) return
    const timer = setInterval(() => {
      if (!document.hidden) load().catch(() => {})
    }, 10000)
    return () => clearInterval(timer)
  }, [counting])
  // What waits for this person: agent requests, writes to approve, deposited keys and key requests.
  const waiting =
    w && w.role !== 'viewer'
      ? w.requests.length +
        w.approvals.length +
        (w.deposits?.length ?? 0) +
        (w.key_requests?.length ?? 0)
      : null
  // The count last read, for one workspace: nothing is new until that workspace has been read once.
  const seen = useRef<{ tenant: string; count: number } | null>(null)
  const [notifying, NP] = useState(() =>
    typeof Notification === 'undefined' ? 'denied' : Notification.permission,
  )
  // The tab's title carries the count, so it shows from another tab; when the count grows while the page is hidden,
  // a browser notification says so, once the person has turned notifications on here.
  useEffect(() => {
    const base = 'OpenPassword · Workspace'
    document.title = waiting ? '(' + waiting + ') ' + base : base
    if (waiting === null || !w) {
      seen.current = null
      return
    }
    const before = seen.current?.tenant === w.tenant ? seen.current.count : null
    seen.current = { tenant: w.tenant, count: waiting }
    if (
      before !== null &&
      waiting > before &&
      document.hidden &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    )
      new Notification('OpenPassword', {
        body:
          waiting - before === 1
            ? 'Something new waits for you'
            : waiting - before + ' new items wait for you',
        tag: 'openpassword-waiting',
      })
  }, [waiting, w?.tenant])
  // Switching away or being signed out also forgets it, so it does not come back with the workspace.
  const saidIn = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (saidIn.current && saidIn.current !== w?.tenant) setSaid({ tenant: '', text: '' })
    saidIn.current = w?.tenant
  }, [w?.tenant])
  // What an activity row is about (app/activity-names.ts says which IDs can be named). Unknown IDs stay as they are.
  const describe = (id: string) => (w ? describeActivityId(w, id) : undefined)
  function close() {
    M('')
    AQ('')
    K('')
    E('')
  }
  async function work(f: () => Promise<void>) {
    if (busy) return
    B(true)
    E('')
    try {
      await f()
    } catch (e) {
      E((e as Error).message)
      if ((e as { status?: number }).status === 401) W(null)
    } finally {
      B(false)
    }
  }
  function go(t: Tab) {
    history.pushState(null, '', paths[t])
    Q('')
    E('')
  }
  function show(m: string, id = '') {
    setSourceItem(null)
    S(id)
    E('')
    K('')
    C([])
    G(
      w?.connections.find(
        (c) => c.active && (!c.access_expires_at || c.access_expires_at > Date.now()),
      )?.id || '',
    )
    M(m)
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const f = Object.fromEntries(form)
    const expiry = (key: string) => (form.get(key) ? Date.parse(String(form.get(key)) + 'Z') : null)
    await work(async () => {
      if (!w) return
      let sealed: Awaited<ReturnType<typeof sealInput>> | undefined
      if (['oauth', 'connection', 'rotate'].includes(modal) && !(modal !== 'oauth' && sourceItem)) {
        const field = modal === 'oauth' ? 'client_secret' : 'secret'
        sealed = await sealInput(String(f[field]), await request('admin/intake', {}))
        delete f[field]
      }
      if (modal === 'oauth') {
        if (selected === 'notion') {
          const a = await request('admin/oauth/notion', {
            label: f.label,
            ownership: f.ownership,
            expires_at: expiry('expires_at'),
            client_id: f.client_id,
            sealed,
          })
          location.assign(a.url)
          return
        }
        const data = await request('admin/oauth/google', {
          ...f,
          expires_at: expiry('expires_at'),
          ...(sourceItem ? { vault_item_id: sourceItem.id } : { sealed }),
          resources: String(f.resources || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        })
        location.assign(data.url)
        return
      }
      if (modal === 'app') {
        const a = await request('admin/apps', {
          label: f.label,
          callback: f.callback,
          audience: f.audience,
          days: Number(f.days),
          classes: form.getAll('classes'),
          member_write_allowed: f.member_write_allowed === 'on',
        })
        if (a.check_credential) {
          K(a.check_credential)
          await load()
          return
        }
      }
      if (modal === 'item') await request('admin/items', f)
      if (modal === 'deleteItem') {
        await request('admin/items/' + selected, undefined, 'DELETE')
        go('Vault items')
      }
      if (modal === 'member') {
        const a = await request('admin/members', { label: f.label, role: f.role })
        K(a.token)
        await load()
        return
      }
      if (modal === 'connection')
        await request('admin/connections', {
          ...f,
          expires_at: expiry('expires_at'),
          ...(sourceItem ? { vault_item_id: sourceItem.id } : { sealed }),
          resources: String(f.resources || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          provider: selected,
        })
      if (modal === 'label')
        await request('admin/connections/' + selected + '/label', { label: f.label })
      if (modal === 'sharing')
        await request('admin/connections/' + selected + '/sharing', {
          label: f.label,
          visibility: f.visibility,
          recipients: form.getAll('recipients'),
          expires_at: expiry('expires_at'),
          organization_expires_at: expiry('organization_expires_at'),
          recipient_expiries: Object.fromEntries(
            form.getAll('recipients').map((id) => [id, expiry('expires/' + id)]),
          ),
        })
      if (modal === 'reconnect') {
        // Back from Google, the same connection carries the new sign-in (see the callback's reconnect branch).
        const a = await request(
          'admin/connections/' + selected + '/oauth-reconnect',
          f.scope ? { scope: f.scope } : {},
        )
        location.href = a.url
        return
      }
      if (modal === 'rotate')
        await request(
          'admin/connections/' + selected + '/rotate',
          sourceItem ? { vault_item_id: sourceItem.id } : { sealed },
        )
      if (modal === 'revoke') {
        // What is revoked follows the item chosen, not the page it was chosen on.
        const target = revokeTarget(w!, selected)
        if (!target) throw Error(revokeGone)
        await request('admin/' + target.path + '/' + selected, undefined, 'DELETE')
        GV(target.label + ': access revoked.')
      }
      if (modal === 'workspace') {
        const a = await request('admin/workspaces', { label: f.label })
        await request('admin/switch', a)
      }
      if (modal === 'grant') {
        // An embeddings model is priced on input tokens only: its tariff has no output rate.
        const inputOnly = !!f.input_only
        if (
          f.budget &&
          (!f.model ||
            !f.input_rate ||
            (!inputOnly && !f.output_rate) ||
            !f.price_date ||
            !f.price_source)
        )
          throw Error(
            'A spending limit needs the model, the prices, the price list address and its date.',
          )
        if (f.budget && inputOnly && f.output_rate)
          throw Error('An input-only price has no output rate. Leave that field empty.')
        const sendLimit = grantSendLimit(checked, f.send_limit)
        const answered = w?.requests.find((r) => r.id === f.host_request)
        const a = await request('admin/grants', {
          host_request: f.host_request || undefined,
          connection_id: grantId,
          operations: checked,
          label: f.label,
          hours: Number(f.hours),
          enrollment: f.delivery === 'enroll' && !f.user_code,
          ...(f.user_code ? { user_code: f.user_code } : {}),
          ...(f.draft_limit ? { draft_limit: Number(f.draft_limit) } : {}),
          ...sendLimit,
          ...(f.call_budget ? { call_budget: Number(f.call_budget) } : {}),
          ...(f.model
            ? {
                model_lease: {
                  model: f.model,
                  calls: Number(f.calls),
                  max_tokens: Number(f.max_tokens),
                  ...(f.add_missing_limit ? { add_missing_limit: true } : {}),
                  ...(f.budget
                    ? {
                        tariff: {
                          budget_micro_usd: budgetMicro(String(f.budget)),
                          input: rateMicro(String(f.input_rate)),
                          ...(inputOnly
                            ? { kind: 'embedding' }
                            : { output: rateMicro(String(f.output_rate)) }),
                          source: f.price_source,
                          as_of: f.price_date,
                        },
                      }
                    : {}),
                },
              }
            : {}),
        })
        if (a.enrollment_token || a.access_token) {
          S(a.device_id)
          K(a.enrollment_token || JSON.stringify(a, null, 2))
          await load()
          return
        }
        if (answered) {
          const service = w?.connections.find((c) => c.id === grantId)?.label
          GV(
            `${f.label} on ${answered.host} now has access to ${service} for ${f.hours} hours. ` +
              'The agent’s openpassword pair finishes on its own.',
          )
        }
      }
      await load()
      close()
    })
  }
  const error = err && (
    <p role="alert" className="error">
      {err}
    </p>
  )
  if (!w)
    return (
      <main className="login">
        <section className="loginArt">
          <Brand />
          <div className="plate" aria-hidden="true">
            <div className="spindle">
              <Vault strokeWidth={0.9} />
            </div>
          </div>
          <div className="loginFoot">
            <LockKeyhole size={16} /> Credential vault
          </div>
        </section>
        <div className="loginPane">
          <Appearance />
          <ConsoleLogin
            request={request}
            done={async (setup) => {
              const data = await load()
              // Activity is the owner's home, for a new workspace too: what waits for them is pinned there.
              if (setup || (data.role === 'owner' && pathname === '/')) go('Activity')
            }}
          />
          {error}
        </div>
      </main>
    )
  const active = w.connections.filter(
      (c) => c.active && (!c.access_expires_at || c.access_expires_at > Date.now()),
    ),
    // Services that still exist but whose sharing deadline has passed: extendable, not missing.
    expired = w.connections.filter(
      (c) => c.active && c.access_expires_at && c.access_expires_at <= Date.now(),
    ),
    name = w.workspaces.find((x) => x.id === w.tenant)?.label,
    selectedConnection = w.connections.find((x) => x.id === grantId)
  // What a request from an agent starts with: the operations that only read and so never ask the owner each time.
  const readsOf = (c?: Connection) =>
    c ? w.providers[c.provider].actions.filter(readsOnly).map((a) => a.id) : []
  const includes = (...values: string[]) => values.join(' ').toLowerCase().includes(q.toLowerCase())
  const list = w.connections.filter((c) =>
    includes(c.label, c.identity, w.providers[c.provider].name, c.vault_item?.title || ''),
  )
  // A deposited key waiting for the owner, as Approvals and the pinned list on /activity show it.
  const depositCard = (d: DepositView) => (
    <article key={d.id}>
      <div className="grow">
        <strong>Add a key for {d.provider_name}</strong>
        <small>
          {d.label} · from “{d.host.label || d.host.id}” · key fingerprint <code>{d.fingerprint}</code>
        </small>
      </div>
      <a href={'/deposits/' + d.id}>Review</a>
    </article>
  )
  // A provider write waiting for approval, approved or denied in place wherever it is shown.
  const approvalCard = (a: Approval) => {
    const agent = w.grants.find((g) => g.id === a.actor)?.label,
      decide = (approve: boolean) =>
        work(async () => {
          await request('admin/approvals/' + a.id, {
            approve,
            ...(a.op === 'loops.contacts.import_chunk'
              ? {
                  shown_manifest_sha256: (a.preview as { manifest_sha256: string }).manifest_sha256,
                }
              : {}),
          })
          DN('')
          GV(
            (approve ? 'Approved: ' : 'Denied: ') +
              describeAction(a.op) +
              (agent ? ' for ' + agent : '') +
              '.',
          )
          await load()
        })
    return (
      <article
        key={a.id}
        className={a.id === linked ? 'linked' : undefined}
        aria-current={a.id === linked ? 'true' : undefined}
        ref={(e) => {
          if (e && a.id === linked && scrolled.current !== a.id) {
            scrolled.current = a.id
            e.scrollIntoView({ block: 'center' })
          }
        }}
      >
        <div className="grow">
          <strong>{describeAction(a.op)}</strong>
          <small>
            {agent} → {w.connections.find((c) => c.id === a.conn)?.label} · {a.op}
          </small>
          <ApprovalPreview operation={a.op} value={a.preview} />
          <div className="actions">
            {denying === a.id ? (
              <>
                <span>Deny this request? It is not carried out, and the agent is told no.</span>
                <button disabled={busy} onClick={() => decide(false)}>
                  Yes, deny
                </button>
                <button disabled={busy} onClick={() => DN('')}>
                  Keep it
                </button>
              </>
            ) : (
              <>
                <button disabled={busy} onClick={() => decide(true)}>
                  Approve request
                </button>
                <button disabled={busy} onClick={() => DN(a.id)}>
                  Deny
                </button>
              </>
            )}
          </div>
        </div>
      </article>
    )
  }
  const btn = (text: string, fn: () => void) => (
    <button type="button" onClick={fn}>
      {text}
    </button>
  )
  // One way to revoke (usability rule 9): the same button on connections, agent access and members, named for what it
  // revokes, then the same confirmation, which says what stops.
  const revokeButton = (id: string, label: string) => (
    <button
      type="button"
      aria-label={'Revoke access for ' + label}
      onClick={() => show('revoke', id)}
    >
      Revoke access
    </button>
  )
  const target = modal === 'revoke' ? revokeTarget(w, selected) : undefined
  const grantState = (g: Grant) =>
    !g.active
      ? 'Revoked'
      : g.expires <= Date.now()
        ? 'Expired'
        : g.host_revoked
          ? 'Computer removed'
          : w.managed_hosts && !g.host
            ? 'Needs a connected computer'
            : 'Active'
  const agentLinks = (c: Connection) => {
    const grants = w.grants.filter((g) => g.connection_id === c.id)
    return (
      <div className="agentLinks">
        <strong>Agent access visible to you</strong>
        {grants.length ? (
          <ul>
            {grants.map((g) => (
              <li key={g.id}>
                <a href={'/agent-access#' + g.id}>{g.label}</a>
                <small>
                  {grantState(g)} · expires {stamp(g.expires)}
                </small>
              </li>
            ))}
          </ul>
        ) : (
          <small>No visible agent access.</small>
        )}
      </div>
    )
  }
  const startGrant = (c: Connection) => {
    show('grant')
    G(c.id)
  }
  const creation =
    w.role === 'viewer' && tab === 'Vault items'
      ? null
      : tab === 'Vault items'
        ? (['Add item', () => show('item')] as const)
        : tab === 'Connections'
          ? (['Add connection', () => show('connection', Object.keys(w.providers)[0])] as const)
          : tab === 'Agent access'
            ? (['Give access', () => show('grant')] as const)
            : null
  return (
    <div className="shell">
      <FingerprintOffer key={w.tenant} request={request} done={() => void load()} />
      <aside data-navigation={navigation ? 'open' : 'closed'}>
        <Brand />
        <button
          className="mobileNavToggle"
          aria-expanded={navigation}
          aria-controls="workspace-nav"
          onClick={() => setNavigation(!navigation)}
        >
          {navigation ? <X size={16} /> : <Menu size={16} />}Menu
        </button>
        <WorkspaceSwitcher
          current={w.tenant}
          spaces={w.workspaces}
          canCreate={w.role === 'owner'}
          create={() => show('workspace')}
          change={(id) =>
            void work(async () => {
              await request('admin/switch', { id })
              await load()
              if (pathname.startsWith('/vault/')) go('Vault items')
            })
          }
        />
        <nav id="workspace-nav" aria-label="Workspace navigation">
          {tabs
            .filter(([t]) => t !== 'Team overview' || w.role === 'owner')
            .map(([t, Icon]) => (
              <a href={paths[t]} key={t} aria-current={t === tab ? 'page' : undefined}>
                <Icon size={18} />
                {t}
                {t === 'Approvals' && w.approvals.length + (w.deposits?.length ?? 0) + (w.key_requests?.length ?? 0) > 0 && (
                  <b>{w.approvals.length + (w.deposits?.length ?? 0) + (w.key_requests?.length ?? 0)}</b>
                )}
                {t === 'Activity' && w.role !== 'viewer' && w.requests.length > 0 && (
                  <b aria-label={w.requests.length + ' agent requests waiting'}>
                    {w.requests.length}
                  </b>
                )}
              </a>
            ))}
        </nav>
        <div className="version">
          OpenPassword <code>v{w.version}</code>
        </div>
        <a className="sourceLink" href="/v1/openapi.json">
          HTTP API reference
        </a>
        <a className="sourceLink" href="/openpassword-source.tar.gz" download>
          Download source
        </a>
        <button
          className="signout"
          onClick={() =>
            work(async () => {
              await request('admin/logout', {})
              sessionStorage.removeItem(laterKey)
              try {
                localStorage.setItem('openpassword.lock', String(Date.now()))
              } catch {}
              W(null)
              close()
            })
          }
        >
          <LogOut size={16} /> Lock workspace
        </button>
      </aside>
      <main className="desk" data-section={tab}>
        <header>
          <span>
            {name} <ChevronRight size={14} /> {tab}
          </span>
          <div className="headActions">
            <Appearance />
            <button
              aria-label="Refresh workspace"
              disabled={busy}
              onClick={() =>
                work(async () => {
                  await load()
                })
              }
            >
              <RefreshCw size={16} />
            </button>
          </div>
        </header>
        <div className="canvas">
          {/* What was just done (given, approved, revoked, connected), on whichever page it was done. */}
          {given && <p role="status">{given}</p>}
          {hostRequest ? (
            <>
              {error && !modal && error}
              <HostRequestPage
                key={w.tenant + '/' + hostRequest}
                id={hostRequest}
                busy={busy}
                request={request}
                work={work}
              />
            </>
          ) : deposit ? (
            <>
              {error && !modal && error}
              <DepositPage
                key={w.tenant + '/' + deposit}
                id={deposit}
                revision={revision}
                busy={busy}
                request={request}
                work={work}
                reload={load}
              />
            </>
          ) : bundle ? (
            <>
              {error && !modal && error}
              <BundlePage
                key={w.tenant + '/' + bundle}
                id={bundle}
                revision={revision}
                providers={w.providers}
                busy={busy}
                request={request}
                work={work}
                reload={load}
                addKey={(provider) => show('connection', provider)}
              />
            </>
          ) : tab === 'Team overview' ? (
            <TeamOverview
              key={w.tenant}
              name={name || w.tenant}
              members={w.members}
              revision={revision}
              request={request}
              open={show}
            />
          ) : tab === 'Private vault' ? (
            <PrivateVault key={w.tenant} providers={w.providers} request={request} />
          ) : tab === 'Vault items' ? (
            <>
              {error && !modal && error}
              <VaultReader
                key={w.tenant}
                path={pathname}
                workspace={name || w.tenant}
                role={w.role}
                revision={revision}
                request={request}
                open={show}
                relationships={(item) => {
                  const linked = w.connections.filter((c) => c.vault_item?.id === item.id)
                  return (
                    <div className="accessMap">
                      <h2>Agent access</h2>
                      {linked.length ? (
                        linked.map((c) => (
                          <div key={c.id}>
                            <a href={'/connections#' + c.id}>{c.label}</a>
                            <small>{w.providers[c.provider].name} connection</small>
                            {agentLinks(c)}
                          </div>
                        ))
                      ) : (
                        <p>No visible provider connections use this item.</p>
                      )}
                      {w.role !== 'viewer' && (
                        <button
                          onClick={() => {
                            show('connection', Object.keys(w.providers)[0])
                            setSourceItem(item)
                          }}
                        >
                          Use for a provider connection
                        </button>
                      )}
                    </div>
                  )
                }}
              />
            </>
          ) : (
            <>
              <div className="heading">
                <div>
                  <h1>{tab}</h1>
                  <p>
                    {
                      {
                        Consumption: 'Review API requests, billed units and estimated spend.',
                        Connections: 'Manage the accounts your people and agents can use.',
                        Integrations:
                          'Explore providers and the operations each connection supports.',
                        'Agent access':
                          'Let an agent use one service account, only for the actions you pick, until a date.',
                        Approvals: 'Review the exact request before a provider write.',
                        'Vault items': 'Store shared passwords and secure notes.',
                        Workspace:
                          'Your sign-in, the people and computers here, and the pause switches.',
                        Activity: 'Inspect recent access decisions and provider activity.',
                      }[tab]
                    }
                  </p>
                </div>
                {creation && (
                  <button
                    className="primary"
                    disabled={busy || (tab === 'Agent access' && !active.length)}
                    onClick={creation[1]}
                  >
                    <Plus size={17} />
                    {creation[0]}
                  </button>
                )}
              </div>
              {error && !modal && error}
              {tab === 'Agent access' &&
                !active.length &&
                (expired.length ? (
                  // A service that only ran out is not missing: say so and offer the fix in place.
                  <div role="status">
                    {expired.map((c) => (
                      <p key={c.id}>
                        Give access is off because {c.label} expired on{' '}
                        {stamp(c.access_expires_at!)}.{' '}
                        {c.manage
                          ? btn('Extend ' + c.label, () => show('sharing', c.id))
                          : 'Ask whoever manages it to extend it.'}
                      </p>
                    ))}
                  </div>
                ) : (
                  <p role="status">
                    Give access is off until there is a service to share:{' '}
                    <a href="/connections">add a service account</a>.
                  </p>
                ))}
              {pathname === '/device' && w.managed_hosts && (
                <p role="status">
                  This workspace takes no pairing codes: agents ask through a connected computer.
                  Connect the agent’s computer under <a href="/workspace">Workspace → Computers</a>,
                  then run <code>openpassword pair</code> there; its request shows on{' '}
                  <a href="/activity">Activity</a>.
                </p>
              )}
              {tab === 'Connections' && (
                <div className="metrics">
                  {[
                    [Vault, 'Active connections', active.length],
                    [
                      KeyRound,
                      'Active agent access',
                      w.grants.filter((x) => grantState(x) === 'Active').length,
                    ],
                    [ShieldCheck, 'Awaiting approval', w.approvals.length],
                  ].map(([I, label, n]) => {
                    const Icon = I as typeof Vault
                    return (
                      <div key={String(label)}>
                        <Icon size={19} />
                        <span>{String(label)}</span>
                        <strong>{String(n)}</strong>
                      </div>
                    )
                  })}
                </div>
              )}
              <section className="panel">
                <div className="toolbar">
                  <h2>
                    {tab === 'Connections'
                      ? 'Credential vault'
                      : tab === 'Integrations'
                        ? 'Provider directory'
                        : tab === 'Agent access'
                          ? 'Agent access'
                          : tab === 'Approvals'
                            ? 'Review queue'
                            : tab === 'Workspace'
                              ? 'Workspace settings'
                              : tab === 'Consumption'
                                ? 'Usage report'
                                : 'Recent events'}
                  </h2>
                  {tab !== 'Consumption' && (
                    <label className="search">
                      <Search size={15} />
                      <input
                        ref={search}
                        aria-label={'Search ' + tab}
                        value={q}
                        onChange={(e) => Q(e.target.value)}
                        placeholder="Search…"
                      />
                      <Command size={12} />K
                    </label>
                  )}
                </div>
                {tab === 'Consumption' && <Consumption key={w.tenant} request={request} />}
                {tab === 'Connections' &&
                  (list.length ? (
                    list.map((c) => (
                      <article key={c.id} id={c.id} tabIndex={-1}>
                        <div className="mark">
                          <Layers />
                        </div>
                        <div className="grow">
                          <strong>{c.label}</strong>
                          <small>
                            {w.providers[c.provider].name} · {c.source}
                            {c.access_expires_at && ' · Access ends ' + stamp(c.access_expires_at)}
                            {c.identity && ' · ' + c.identity}
                            {c.manage &&
                              ' · ' +
                                {
                                  private: 'Only you',
                                  specific: 'Specific people',
                                  organization: 'Whole organization',
                                }[c.visibility]}
                          </small>
                          <details
                            className="connectionAccess"
                            open={
                              (typeof window !== 'undefined' && location.hash === '#' + c.id) ||
                              undefined
                            }
                          >
                            <summary>Credential and agent access</summary>
                            <small>Credential source</small>
                            {c.vault_item ? (
                              <a href={'/vault/' + c.vault_item.id}>{c.vault_item.title}</a>
                            ) : c.private_source ? (
                              <a href="/private-vault">Copy delegated from your private vault</a>
                            ) : (
                              <span>Stored on this provider connection</span>
                            )}
                            {agentLinks(c)}
                            {active.some((x) => x.id === c.id) && (
                              <button onClick={() => startGrant(c)}>Give an agent access</button>
                            )}
                          </details>
                        </div>
                        <span className={'pill ' + (c.active ? 'ok' : '')}>
                          {!c.active
                            ? 'Revoked'
                            : c.access_expires_at && c.access_expires_at <= Date.now()
                              ? 'Expired'
                              : 'Active'}
                        </span>
                        {!!c.active && c.manage && (
                          <div className="actions">
                            {btn('Edit label', () => show('label', c.id))}
                            {btn('Edit access', () => show('sharing', c.id))}
                            {c.provider === 'google_workspace'
                              ? btn('Reconnect', () => show('reconnect', c.id))
                              : btn('Rotate', () => show('rotate', c.id))}
                            {revokeButton(c.id, c.label)}
                          </div>
                        )}
                      </article>
                    ))
                  ) : (
                    <div className="empty">
                      <Vault />
                      <h3>{q ? 'No matching connections' : 'Your vault is ready'}</h3>
                      <p>
                        {q
                          ? 'Try a provider or account name.'
                          : 'Add a provider account, then give an agent access to the operations it needs.'}
                      </p>
                      {!q && btn('Browse integrations', () => go('Integrations'))}
                    </div>
                  ))}
                {tab === 'Integrations' && (
                  <ProviderDirectory
                    providers={w.providers}
                    query={q}
                    open={(id) => show('provider', id)}
                  />
                )}
                {tab === 'Agent access' &&
                  (w.grants.length ? (
                    w.grants
                      .filter((g) => {
                        const connection = w.connections.find((c) => c.id === g.connection_id)
                        return includes(
                          g.label,
                          g.id,
                          g.model || '',
                          g.ops,
                          connection?.label || '',
                          connection?.vault_item?.title || '',
                        )
                      })
                      .map((g) => (
                        <article key={g.id} id={g.id} tabIndex={-1}>
                          <KeyRound />
                          <div className="grow">
                            <strong>{g.label}</strong>
                            <small>
                              {g.host || 'Not tied to a computer'} · {grantState(g)} · Expires{' '}
                              {stamp(g.expires)}
                            </small>
                            {(() => {
                              const c = w.connections.find((c) => c.id === g.connection_id)
                              return c ? (
                                <div className="grantPath">
                                  <span>
                                    Provider connection{' '}
                                    <a href={'/connections#' + c.id}>{c.label}</a>
                                  </span>
                                  <span>
                                    Credential source{' '}
                                    {c.vault_item ? (
                                      <a href={'/vault/' + c.vault_item.id}>{c.vault_item.title}</a>
                                    ) : c.private_source ? (
                                      <a href="/private-vault">
                                        Copy delegated from your private vault
                                      </a>
                                    ) : (
                                      'Stored on connection'
                                    )}
                                  </span>
                                </div>
                              ) : (
                                <small>Connection unavailable</small>
                              )
                            })()}
                            <small>
                              Can: {JSON.parse(g.ops).map(describeAction).join(', ')}
                              {g.model && ' · Model ' + g.model}
                              {!!g.add_missing_limit &&
                                ' · A request with no length limit gets the agent access limit'}
                            </small>
                            {g.connected_at && (
                              <small>Client connected {stamp(g.connected_at)}</small>
                            )}
                            <details>
                              <summary>Details</summary>
                              <small>
                                Actions · {JSON.parse(g.ops).join(', ')}
                                <br />
                                Access ID · <code>{g.id}</code>
                              </small>
                            </details>
                          </div>
                          {g.active && g.expires > Date.now() ? revokeButton(g.id, g.label) : null}
                        </article>
                      ))
                  ) : (
                    <div className="empty">
                      <KeyRound />
                      <h3>No agent has access yet</h3>
                      <p>
                        {active.length
                          ? 'Choose Give access to connect your first agent.'
                          : 'Add a service account first.'}
                      </p>
                    </div>
                  ))}
                {tab === 'Approvals' &&
                  linked &&
                  !given &&
                  !w.approvals.some((a) => a.id === linked) && (
                    <p role="status">
                      That request is not waiting here. It may have been decided or have expired, or it
                      may belong to another workspace or to a connection your account cannot approve:
                      check which workspace you are in. Anything waiting here is below.
                    </p>
                  )}
                {tab === 'Approvals' && w.role === 'owner' && (
                  <KeyAccess busy={busy} request={request} work={work} reload={load} />
                )}
                {tab === 'Approvals' && (w.deposits ?? []).map(depositCard)}
                {tab === 'Approvals' &&
                  (w.approvals.length || w.deposits?.length ? (
                    w.approvals
                      .filter((a) => a.id === linked || includes(a.op, a.id, describeAction(a.op)))
                      .sort((a, b) => Number(b.id === linked) - Number(a.id === linked))
                      .map(approvalCard)
                  ) : w.key_requests?.length ? null : (
                    <div className="empty">
                      <ShieldCheck />
                      <h3>No pending requests</h3>
                      <p>Provider writes appear here before execution.</p>
                    </div>
                  ))}
                {tab === 'Workspace' && (
                  <>
                    <Profile request={request} />
                    {w.role === 'owner' && (
                      <section className="authentication">
                        <h2>People</h2>
                        <p>
                          Viewers can see what exists and the history. Editors can open shared
                          passwords and give agents access.
                        </p>
                        {btn('Add member', () => show('member'))}
                        {w.members
                          .filter((m) => includes(m.label, m.role))
                          .map((m) => (
                            <article key={m.id}>
                              <div className="grow">
                                <strong>{m.label}</strong>
                                <small>{m.role}</small>
                              </div>
                              {m.active ? revokeButton(m.id, m.label) : 'Revoked'}
                            </article>
                          ))}
                      </section>
                    )}
                    {w.role === 'owner' && (
                      <HostDirectory
                        key={w.tenant}
                        hosts={w.hosts}
                        managed={w.managed_hosts}
                        version={w.version}
                        packaged={w.packaged}
                        request={request}
                        reload={load}
                      />
                    )}
                    {w.role === 'owner' && <Authentication request={request} />}
                    {w.role === 'owner' && (
                      <section className="authentication">
                        <h2>Software updates</h2>
                        <p>Updates from Settings are currently unavailable.</p>
                        <button type="button" disabled>Update OpenPassword</button>
                      </section>
                    )}
                    <section className="authentication">
                      <h2>Safety</h2>
                      <article>
                        <ShieldCheck />
                        <div className="grow">
                          <strong>All agent activity</strong>
                          <small>{w.paused ? 'Paused' : 'Running'} in this workspace</small>
                        </div>
                        {w.role === 'owner' &&
                          btn(w.paused ? 'Resume all agents' : 'Pause all agents', () =>
                            work(async () => {
                              await request('admin/dispatch', { paused: !w.paused })
                              await load()
                            }),
                          )}
                      </article>
                      {w.role === 'owner' && (
                        <details>
                          <summary>Pause one service</summary>
                          {Object.entries(w.providers).map(([p, v]) => (
                            <div key={p}>
                              <article>
                                <div className="grow">
                                  <strong>{v.name}</strong>
                                  <small>
                                    {w.provider_stops.includes(p) ? 'Paused' : 'Running'}
                                  </small>
                                </div>
                                {btn(w.provider_stops.includes(p) ? 'Resume' : 'Pause', () =>
                                  work(async () => {
                                    await request('admin/dispatch/' + p, {
                                      paused: !w.provider_stops.includes(p),
                                    })
                                    await load()
                                  }),
                                )}
                              </article>
                              <details>
                                <summary>{v.name}: pause one action</summary>
                                {v.actions.map((a) => (
                                  <article key={a.id}>
                                    <strong className="grow">{a.id}</strong>
                                    {btn(
                                      w.operation_stops.includes(a.id) ? 'Resume' : 'Pause',
                                      () =>
                                        work(async () => {
                                          await request('admin/dispatch/' + p + '/' + a.id, {
                                            paused: !w.operation_stops.includes(a.id),
                                          })
                                          await load()
                                        }),
                                    )}
                                  </article>
                                ))}
                              </details>
                            </div>
                          ))}
                        </details>
                      )}
                    </section>
                    {w.billing.length > 0 && (
                      <section className="authentication">
                        <h2>Model spending</h2>
                        {w.billing.map((b, i) => (
                          <article key={i}>
                            <div className="grow">
                              <strong>{b.label}</strong>
                              <small>
                                {dollars(b.spent)} spent · {dollars(b.held)} reserved ·{' '}
                                {dollars(b.available)} left
                              </small>
                            </div>
                          </article>
                        ))}
                      </section>
                    )}
                    {w.role === 'owner' && (
                      <section className="authentication">
                        <h2>Identity applications</h2>
                        <p>Let another app use this workspace to sign people in.</p>
                        {btn('Register app', () => show('app'))}
                        {w.apps
                          .filter((a) => includes(a.label, a.audience))
                          .map((a) => {
                            const expanded =
                              applicationDetail?.tenant === w.tenant &&
                              applicationDetail.id === a.id
                            const detailId = 'details-' + a.id

                            return (
                              <div key={a.id}>
                                <article>
                                  <div className="grow">
                                    <strong>{a.label}</strong>
                                    <small>{a.audience}</small>
                                  </div>
                                  <button
                                    type="button"
                                    aria-controls={detailId}
                                    aria-expanded={expanded}
                                    onClick={() =>
                                      setApplicationDetail(
                                        expanded ? null : { tenant: w.tenant, id: a.id },
                                      )
                                    }
                                  >
                                    {expanded ? 'Hide details' : 'View details'}
                                  </button>
                                  {btn(a.active ? 'Suspend' : 'Activate', () =>
                                    work(async () => {
                                      await request('admin/apps/' + a.id, { active: !a.active })
                                      await load()
                                    }),
                                  )}
                                </article>
                                <div id={detailId} hidden={!expanded}>
                                  {expanded && (
                                    <ApplicationDetails
                                      key={w.tenant + ':' + a.id + ':' + revision}
                                      id={a.id}
                                      read={readApplications}
                                    />
                                  )}
                                </div>
                              </div>
                            )
                          })}
                      </section>
                    )}
                  </>
                )}
                {/* Offered with nothing waiting too, so the first arrival can already be announced. */}
                {tab === 'Activity' && w.role !== 'viewer' && notifying === 'default' && (
                  <p>
                    {btn(
                      'Notify me when something new waits',
                      () => void Notification.requestPermission().then(NP),
                    )}
                  </p>
                )}
                {tab === 'Activity' &&
                  w.role !== 'viewer' &&
                  w.requests.length +
                    w.approvals.length +
                    (w.deposits?.length ?? 0) +
                    (w.key_requests?.length ?? 0) >
                    0 && (
                    <section className="authentication pinned" aria-labelledby="waiting-heading">
                      <h2 id="waiting-heading">Waiting for you</h2>
                      {w.requests.map((r) => (
                        <article key={r.id} id={requestAnchor(r.id)}>
                          <div className="grow">
                            <strong>{r.label} asks for access</strong>
                            <small>
                              From {r.host} · request {r.id}
                            </small>
                          </div>
                          {btn('Give ' + r.label + ' access', () => {
                            show('grant')
                            AQ(r.id)
                            GV('')
                            // Reading only, to start: anything that writes stays one tick away and asks each time.
                            C(readsOf(active[0]))
                          })}
                        </article>
                      ))}
                      {(w.deposits ?? []).map(depositCard)}
                      {w.approvals.map(approvalCard)}
                      {(w.key_requests?.length ?? 0) > 0 && (
                        <article>
                          <div className="grow">
                            <strong>Key requests waiting: {w.key_requests?.length}</strong>
                            <small>An agent asks to use a key</small>
                          </div>
                          {btn('Review approvals', () => go('Approvals'))}
                        </article>
                      )}
                    </section>
                  )}
                {tab === 'Activity' && (
                  <ActivityFeed
                    key={w.tenant}
                    query={q}
                    describe={describe}
                    onNew={() => void load().catch(() => {})}
                  />
                )}
              </section>
            </>
          )}
        </div>
      </main>
      <dialog ref={dialog} onCancel={close} aria-labelledby="dialog-title">
        <div className="dialogHead">
          <h2 id="dialog-title">
            {
              (
                {
                  item: 'Add vault item',
                  deleteItem: 'Delete vault item',
                  app: 'Register identity application',
                  member: tokens ? 'Member access token' : 'Add workspace member',
                  oauth:
                    selected === 'notion'
                      ? 'Connect Notion with OAuth'
                      : 'Connect Google with OAuth',
                  connection: 'Add a service account',
                  provider: w.providers[selected]?.name,
                  label: 'Edit connection label',
                  sharing: 'Edit access',
                  rotate: 'Rotate credential',
                  reconnect: 'Reconnect with Google',
                  revoke: 'Revoke access',
                  grant: tokens ? 'Agent credentials' : 'Give an agent access',
                  workspace: 'New workspace',
                } as Record<string, string>
              )[modal]
            }
          </h2>
          <button aria-label="Close dialog" onClick={close}>
            <X size={18} />
          </button>
        </div>
        {modal === 'provider' ? (
          <>
            <p>{w.providers[selected]?.group}</p>
            <ul>
              {w.providers[selected]?.actions.map((a) => (
                <li key={a.id}>
                  <code>{a.id}</code>
                  <small>{a.method === 'GET' ? 'Read' : 'Approval required'}</small>
                </li>
              ))}
            </ul>
            {
              <button className="primary" onClick={() => M('connection')}>
                Connect account <ArrowUpRight size={16} />
              </button>
            }
          </>
        ) : tokens ? (
          <>
            {modal === 'grant' &&
              (() => {
                const issued = w.grants.find((g) => g.id === selected)
                if (!issued) return null
                const connection = w.connections.find((c) => c.id === issued.connection_id)
                return (
                  <section className="itemPicker">
                    <strong>
                      {issued.label} can use {connection?.label || 'the provider connection'}
                    </strong>
                    <span>
                      {JSON.parse(issued.ops).join(', ')}
                      {issued.model && ' · ' + issued.model}
                    </span>
                    <span>Agent access expires {stamp(issued.expires)}</span>
                    <a href={'/agent-access#' + issued.id} onClick={close}>
                      View or revoke this agent access
                    </a>
                  </section>
                )
              })()}
            <p>
              {modal === 'member'
                ? 'Send the sign-in address and token through a private channel. The token gives workspace access until you revoke the member.'
                : modal === 'app'
                  ? 'Copy the action-check credential now and provide it to the registered application.'
                  : modal === 'grant' && !tokens.startsWith('{')
                    ? 'On the client machine, set OPENPASSWORD_BROKER to this server, run openpassword connect and paste this single-use token. It expires within 10 minutes.'
                    : 'Copy these credentials now. The access token expires in 15 minutes or when the agent access ends.'}
            </p>
            {modal === 'grant' && !tokens.startsWith('{') && (
              <>
                <a href="/openpassword-cli.cjs" download="openpassword">
                  Download CLI (Node.js 24+)
                </a>
                <CopyableValue
                  value={`export OPENPASSWORD_BROKER=${location.origin}\nopenpassword connect`}
                  what="commands"
                  multiline
                />
              </>
            )}
            {modal === 'member' ? (
              <>
                <p>Member sign-in address</p>
                <CopyableValue value={location.origin + '/?member=1'} what="address" />
                <p>Member access token</p>
                <CopyableValue value={tokens} what="member token" masked="Member access token" />
              </>
            ) : (
              <CopyableValue value={tokens} what="credentials" multiline />
            )}
          </>
        ) : (
          <form onSubmit={submit}>
            {modal === 'connection' && (
              <>
                <label>
                  Service (Required)
                  <select value={selected} onChange={(e) => S(e.target.value)}>
                    {Object.entries(w.providers).map(([id, p]) => (
                      <option key={id} value={id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Account name (Required)
                  <input name="label" required placeholder="Editorial account" />
                  <small>Your own name for it.</small>
                </label>
                <label>
                  Account email or ID (Required)
                  <input name="external_identity" required placeholder="team@example.com" />
                  <small>Whose account this key or password belongs to.</small>
                </label>
              </>
            )}
            {modal === 'connection' && resourceFields[selected] && (
              <label key={selected}>
                {resourceFields[selected].label} (
                {resourceFields[selected].needed ? 'Required' : 'Optional'})
                <input
                  name="resources"
                  required={resourceFields[selected].needed}
                  placeholder={resourceFields[selected].example}
                />
                <small>Separate several with commas. {resourceFields[selected].help}</small>
              </label>
            )}
            {modal === 'connection' &&
              !sourceItem &&
              selected === 'google_workspace' &&
              btn('Sign in with Google instead', () => M('oauth'))}
            {modal === 'connection' &&
              !sourceItem &&
              selected === 'notion' &&
              btn('Authorize with Notion', () => M('oauth'))}
            {modal === 'oauth' && (
              <>
                <p>Register this redirect URI in your OAuth client settings.</p>
                <CopyableValue
                  value={`${location.origin}/api/oauth/${selected === 'notion' ? 'notion' : 'google'}/callback`}
                  what="address"
                />
                <label>
                  Account name (Required)
                  <input name="label" required />
                </label>
                <label>
                  Client ID (Required)
                  <input name="client_id" required />
                </label>
                <label>
                  Client secret (Required)
                  <input name="client_secret" type="password" required />
                </label>
                {selected !== 'notion' && (
                  <>
                    <label>
                      Gmail label IDs it may read (Optional)
                      <input name="resources" />
                    </label>
                    <label>
                      What Google should allow (Required)
                      <select name="scope">
                        {googleScopes.map((v) => (
                          <option key={v} value={'https://www.googleapis.com/auth/' + v}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
              </>
            )}
            {['connection', 'oauth'].includes(modal) && (
              <label>
                Who owns it (Required)
                <select
                  name="ownership"
                  defaultValue={w.role === 'owner' ? 'organization' : 'personal'}
                >
                  <option value="personal">Me · private until shared</option>
                  {w.role === 'owner' && (
                    <option value="organization">Organization · everyone in this workspace</option>
                  )}
                </select>
              </label>
            )}
            {['connection', 'oauth'].includes(modal) && (
              <ExpiryField label="Expires" name="expires_at" />
            )}
            {modal === 'label' && (
              <label>
                Connection label (Required)
                <input
                  name="label"
                  defaultValue={w.connections.find((connection) => connection.id === selected)?.label}
                  required
                  onInput={(event) => {
                    const input = event.currentTarget
                    input.setCustomValidity(
                      [...input.value.trim()].length > 200 ? 'Use at most 200 characters.' : '',
                    )
                  }}
                />
              </label>
            )}
            {modal === 'sharing' &&
              (() => {
                const c = w.connections.find((x) => x.id === selected)!
                return (
                  <>
                    <label>
                      Account name (Required)
                      <input name="label" defaultValue={c.label} required />
                    </label>
                    <label>
                      Who can use it (Required)
                      <select name="visibility" defaultValue={c.visibility}>
                        {c.source !== 'Organization' && (
                          <>
                            <option value="private">Only me</option>
                            <option value="specific">Specific people</option>
                          </>
                        )}
                        <option value="organization">Whole organization</option>
                      </select>
                    </label>
                    <ExpiryField
                      label="Credential expiry"
                      name="expires_at"
                      initial={c.expires_at}
                    />
                    <ExpiryField
                      label="Whole-organization sharing expiry"
                      name="organization_expires_at"
                      initial={c.organization_expires_at}
                    />
                    {c.source !== 'Organization' && (
                      <fieldset>
                        <legend>
                          People with access when “Specific people” is selected (Optional)
                        </legend>
                        {w.directory.map((m) => (
                          <div key={m.id}>
                            <label>
                              <input
                                type="checkbox"
                                name="recipients"
                                value={m.id}
                                defaultChecked={c.recipients.includes(m.id)}
                              />
                              {m.label}
                            </label>
                            <ExpiryField
                              label={m.label + ' sharing expiry'}
                              name={'expires/' + m.id}
                              initial={c.recipient_expiries[m.id]}
                            />
                          </div>
                        ))}
                      </fieldset>
                    )}
                  </>
                )
              })()}
            {['connection', 'rotate'].includes(modal) && w.role !== 'viewer' && (
              <ItemPicker request={request} selected={sourceItem} select={setSourceItem} />
            )}
            {modal === 'rotate' && <p>Existing agent access will use the replacement credential.</p>}
            {modal === 'reconnect' && (
              <>
                <p>
                  Sign in to Google again as{' '}
                  {w.connections.find((c) => c.id === selected)?.identity}. The connection and every
                  agent access on it stay as they are; only its Google sign-in is renewed.
                </p>
                <label>
                  What Google should allow
                  <select name="scope" defaultValue="">
                    <option value="">The same as before</option>
                    {googleScopes.map((v) => (
                      <option key={v} value={'https://www.googleapis.com/auth/' + v}>
                        {v}
                      </option>
                    ))}
                  </select>
                  <small>Choose one only if Google should allow something else this time.</small>
                </label>
              </>
            )}
            {['connection', 'rotate'].includes(modal) && !sourceItem && (
              <label>
                {selected === 'supabase_data'
                  ? 'Project and key, as JSON (Required)'
                  : selected === 'twilio'
                    ? 'Account SID and auth token, as SID:token (Required)'
                    : 'Key or password from the service (Required)'}
                <input type="password" autoComplete="new-password" name="secret" required />
              </label>
            )}
            {modal === 'revoke' && (
              <p>
                {target ? (
                  <>
                    Revoke access for <strong>{target.label}</strong>? {target.effect}
                  </>
                ) : (
                  revokeGone
                )}
              </p>
            )}
            {modal === 'deleteItem' && <p>Delete this vault item from the workspace?</p>}
            {modal === 'item' && (
              <>
                <p>
                  This item is stored in the shared workspace vault. For a credential only you can
                  unlock, use <a href="/private-vault">your private vault</a>.
                </p>
                <label>
                  Item title
                  <input name="title" required />
                </label>
                <label>
                  Username (optional)
                  <input name="username" />
                </label>
                <label>
                  Password or secure note
                  <textarea name="value" required autoComplete="off" />
                </label>
              </>
            )}
            {modal === 'app' && (
              <>
                <label>
                  App name (Required)
                  <input name="label" required />
                </label>
                <label>
                  Return address, https (Required)
                  <input name="callback" type="url" required />
                  <small>Where the app receives the sign-in.</small>
                </label>
                <label>
                  App ID or domain (Required)
                  <input name="audience" required placeholder="app.example.com" />
                  <small>The name the app expects to be called.</small>
                </label>
                <label>
                  Valid for, in days (Required)
                  <input name="days" type="number" min="1" max="365" defaultValue="30" required />
                </label>
              </>
            )}
            {modal === 'app' && (
              <fieldset>
                <legend>Let the app act for you (Optional)</legend>
                {[
                  ['conversation.read', 'Read conversations'],
                  ['conversation.write', 'Write in conversations'],
                  ['attention.write', 'Ask for your attention'],
                ].map(([c, words]) => (
                  <label key={c}>
                    <input type="checkbox" name="classes" value={c} />
                    {words} (Optional)
                  </label>
                ))}
                <label>
                  <input type="checkbox" name="member_write_allowed" />
                  Let editors approve actions that write (Optional)
                </label>
              </fieldset>
            )}
            {modal === 'member' && (
              <>
                <label>
                  Member name (Required)
                  <input name="label" required />
                </label>
                <label>
                  Role (Required)
                  <select name="role" defaultValue="viewer">
                    <option value="viewer">Viewer · can see what exists and the history</option>
                    <option value="editor">
                      Editor · can open shared passwords and give access
                    </option>
                  </select>
                </label>
              </>
            )}
            {modal === 'workspace' && (
              <label>
                Workspace name (Required)
                <input name="label" required />
              </label>
            )}
            {modal === 'grant' && (
              <>
                <label>
                  Agent name (Required)
                  <input
                    name="label"
                    required
                    placeholder="Newsletter assistant"
                    defaultValue={w.requests.find((r) => r.id === asked)?.label}
                  />
                  <small>
                    {asked
                      ? 'The name the agent gave; change it if you like.'
                      : 'Your own name for it.'}
                  </small>
                </label>
                <label>
                  Service account (Required)
                  <select
                    value={grantId}
                    onChange={(e) => {
                      G(e.target.value)
                      C(asked ? readsOf(w.connections.find((c) => c.id === e.target.value)) : [])
                    }}
                  >
                    {active.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label} · {c.source}
                      </option>
                    ))}
                  </select>
                </label>
                <fieldset>
                  <legend>What it may do (Required: pick at least one)</legend>
                  <p>
                    The agent acts through OpenPassword and never receives the service’s password or
                    key.
                  </p>
                  {selectedConnection &&
                    w.providers[selectedConnection.provider].actions.map((a) => (
                      <label className="check" key={a.id}>
                        <input
                          type="checkbox"
                          value={a.id}
                          checked={checked.includes(a.id)}
                          onChange={(e) =>
                            C(
                              e.target.checked
                                ? [...checked, a.id]
                                : checked.filter((x) => x !== a.id),
                            )
                          }
                        />
                        <span>
                          {describeAction(a.id)}
                          <small>
                            {approvalWords(a, w.role === 'owner')}
                            {a.id}
                          </small>
                        </span>
                      </label>
                    ))}
                </fieldset>
                {w.role === 'owner' && checked.some((op) => draftActions.includes(op)) && (
                  <label>
                    Unsent drafts it may make each day without asking (Optional)
                    <input name="draft_limit" type="number" min="1" max="100" />
                    <small>
                      Up to this many a day (UTC) are made without asking you; a HubSpot change that
                      names an audience still asks. Leave empty to be asked every time.
                    </small>
                  </label>
                )}
                {checked.some((op) => whatsappSendActions.includes(op)) && (
                  <label>
                    Twilio messages it may send each day (
                    {checked.includes(templateSendAction) ? 'Required' : 'Optional'})
                    <input
                      name="send_limit"
                      type="number"
                      min={checked.includes(templateSendAction) ? 1 : 0}
                      max="1000"
                      required={checked.includes(templateSendAction)}
                    />
                    <small>
                      Template and free-form sends count together, per day (UTC), whoever they are from or to,
                      and you still approve each one.{' '}
                      {checked.includes(templateSendAction)
                        ? 'Template messages are never sent without this limit.'
                        : 'Leave empty for no daily limit.'}
                    </small>
                  </label>
                )}
                {w.role === 'owner' && checked.some((op) => budgetActions.includes(op)) && (
                  <label>
                    Calls it may make without asking, until this access ends (Optional)
                    <input name="call_budget" type="number" min="1" max="1000" />
                    <small>
                      Up to this many image calls or key reveals are made without asking you. Leave empty to be asked
                      every time.
                    </small>
                  </label>
                )}
                <label>
                  How long, in hours (Required)
                  <input type="number" min="1" max="720" defaultValue="24" name="hours" required />
                </label>
                <div>
                  {[
                    ['1 day', 24],
                    ['7 days', 168],
                    ['30 days', 720],
                  ].map(([words, hours]) => (
                    <button
                      key={words}
                      type="button"
                      onClick={(e) => {
                        const field = e.currentTarget.form?.elements.namedItem(
                          'hours',
                        ) as HTMLInputElement
                        field.value = String(hours)
                      }}
                    >
                      {words}
                    </button>
                  ))}
                </div>
                {selectedConnection?.access_expires_at && (
                  <small>
                    Access ends no later than {stamp(selectedConnection.access_expires_at)}.
                  </small>
                )}
                {!!selectedConnection &&
                  checked.includes(selectedConnection.provider + '.chat') && (
                    <fieldset>
                      <legend>Use a model without asking each time (Optional)</legend>
                      <label>
                        Model (Optional)
                        <input name="model" placeholder="The provider’s model name" />
                        <small>Leave empty to be asked before each request.</small>
                      </label>
                      <label>
                        Most requests (Required with a model)
                        <input name="calls" type="number" min="1" max="10000" defaultValue="10" />
                      </label>
                      <label>
                        Longest reply, in tokens (Required with a model)
                        <input
                          name="max_tokens"
                          type="number"
                          min="1"
                          max="32768"
                          defaultValue="1024"
                        />
                      </label>
                      <label className="check">
                        <input type="checkbox" name="add_missing_limit" />
                        <span>If a request sets no length limit, use the agent access limit (Optional)</span>
                      </label>
                      <details>
                        <summary>Spending limit (Optional)</summary>
                        <label>
                          Limit, US$, up to 1,000,000 (Required for a spending limit)
                          <input name="budget" inputMode="decimal" placeholder="5.00" />
                        </label>
                        <label>
                          Input price, US$ per million tokens, 0 to 1,000 (Required for a spending
                          limit)
                          <input name="input_rate" inputMode="decimal" />
                        </label>
                        <label>
                          Output price, US$ per million tokens, 0 to 1,000 (Required for a spending
                          limit, except embeddings)
                          <input name="output_rate" inputMode="decimal" />
                        </label>
                        <label>
                          <input type="checkbox" name="input_only" />
                          Embeddings model with no output price (Optional)
                        </label>
                        <label>
                          Web address of the price list (Required for a spending limit)
                          <input name="price_source" type="url" />
                        </label>
                        <label>
                          Date you read the price (Required for a spending limit)
                          <input name="price_date" type="date" />
                        </label>
                      </details>
                    </fieldset>
                  )}
                {w.managed_hosts ? (
                  <label>
                    Which agent request (Required)
                    <select
                      name="host_request"
                      required
                      defaultValue={asked}
                      onChange={(e) => {
                        // A name filled in from a request follows the request chosen; one the owner typed stays.
                        if (!asked || !e.target.value) return
                        const name = e.target.form!.elements.namedItem('label') as HTMLInputElement
                        const labelOf = (id: string) => w.requests.find((r) => r.id === id)?.label
                        if (name.value === labelOf(asked))
                          name.value = labelOf(e.target.value) ?? ''
                        AQ(e.target.value)
                      }}
                    >
                      <option value="">Choose a waiting request</option>
                      {w.requests.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.label} on {r.host} · {r.id}
                        </option>
                      ))}
                    </select>
                    <small>
                      {w.requests.length
                        ? 'The request the agent made from its computer.'
                        : 'No agent is waiting. On the agent’s computer run openpassword pair; its request appears here and on Activity.'}
                    </small>
                  </label>
                ) : (
                  <>
                    <label>
                      How the agent receives it (Required)
                      <select name="delivery">
                        <option value="enroll">A one-time code for the command-line client</option>
                        <option value="api">API access tokens</option>
                      </select>
                    </label>
                    <label>
                      Pairing code the agent showed (Optional)
                      <input name="user_code" />
                    </label>
                  </>
                )}
              </>
            )}
            {error}
            {modal === 'grant' && !checked.length && (
              <p id="grant-blocked">
                <small>Tick at least one thing it may do above to give access.</small>
              </p>
            )}
            <button
              className="primary"
              disabled={
                busy || (modal === 'grant' && !checked.length) || (modal === 'revoke' && !target)
              }
              aria-describedby={modal === 'grant' && !checked.length ? 'grant-blocked' : undefined}
            >
              {
                (
                  {
                    item: 'Save item',
                    deleteItem: 'Delete item',
                    app: 'Register application',
                    member: 'Create member token',
                    oauth: selected === 'notion' ? 'Continue to Notion' : 'Continue to Google',
                    connection: 'Save connection',
                    label: 'Save label',
                    sharing: 'Save changes',
                    rotate: 'Rotate credential',
                    reconnect: 'Continue to Google',
                    grant: 'Give access',
                    revoke: 'Revoke access',
                    workspace: 'Create workspace',
                  } as Record<string, string>
                )[modal]
              }
            </button>
          </form>
        )}
      </dialog>
    </div>
  )
}
