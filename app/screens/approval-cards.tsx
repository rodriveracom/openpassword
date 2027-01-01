// The two things that wait for the owner wherever they are listed: a deposited key, and a provider write.
import type { MutableRefObject } from 'react'
import type { DepositView } from '../../contracts/console/approval-views'
import { describeAction } from '../action-words'
import { ApprovalPreview } from '../approval-preview'
import { request } from '../console/api'
import type { Approval, Workspace } from '../console/types'

export function approvalCards({
  w,
  linked,
  scrolled,
  denying,
  deny,
  busy,
  work,
  load,
  said,
}: {
  w: Workspace
  linked: string
  scrolled: MutableRefObject<string>
  denying: string
  deny: (id: string) => void
  busy: boolean
  work: (f: () => Promise<void>) => Promise<void>
  load: () => Promise<Workspace>
  said: (text: string) => void
}) {
  // A deposited key waiting for the owner, as Approvals and the pinned list on /activity show it.
  const depositCard = (d: DepositView) => (
    <article key={d.id}>
      <div className="grow">
        <strong>Add a key for {d.provider_name}</strong>
        <small>
          {d.label} · from “{d.host.label || d.host.id}” · key fingerprint{' '}
          <code>{d.fingerprint}</code>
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
          deny('')
          said(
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
          {/* Who asks, where it goes and what it does come first; the exact arguments follow. */}
          <strong>
            {agent ?? 'An agent'} → {w.connections.find((c) => c.id === a.conn)?.label ?? a.conn}
          </strong>
          <p>{describeAction(a.op)}</p>
          <small>{a.op}</small>
          <ApprovalPreview operation={a.op} value={a.preview} />
          <div className="actions">
            {denying === a.id ? (
              <>
                <span>Deny this request? It is not carried out, and the agent is told no.</span>
                <button disabled={busy} onClick={() => decide(false)}>
                  Yes, deny
                </button>
                <button disabled={busy} onClick={() => deny('')}>
                  Keep it
                </button>
              </>
            ) : (
              <>
                <button className="primary" disabled={busy} onClick={() => decide(true)}>
                  Approve request
                </button>
                <button disabled={busy} onClick={() => deny(a.id)}>
                  Deny
                </button>
              </>
            )}
          </div>
        </div>
      </article>
    )
  }
  return { depositCard, approvalCard }
}
