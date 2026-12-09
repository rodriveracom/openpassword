'use client'
// One page for a key deposit. The key itself is never shown: the owner compares its fingerprint with the one the
// depositing computer printed, and the approval sends that fingerprint back.
import { useEffect, useState } from 'react'
import type { DepositView } from '../server/deposits'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>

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

export function DepositPage({
  id,
  revision,
  busy,
  request,
  work,
  reload,
}: {
  id: string
  revision: number
  busy: boolean
  request: Request
  work: (f: () => Promise<void>) => Promise<void>
  reload: () => Promise<unknown>
}) {
  const [view, setView] = useState<DepositView>()
  const [problem, setProblem] = useState('')
  useEffect(() => {
    let live = true
    request('admin/deposits/' + encodeURIComponent(id))
      .then((v: DepositView) => {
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
  if (!view) return <p role="status">Reading the deposit…</p>
  const act = (path: string, body: unknown) =>
    work(async () => {
      await request('admin/deposits/' + encodeURIComponent(id) + '/' + path, body)
      await reload()
    })
  return (
    <>
      <div className="heading">
        <div>
          <h1>Add a key for {view.provider_name}</h1>
          <p>
            Sent by the computer “{view.host.label || view.host.id}”. The account name and ID are
            its words.
          </p>
        </div>
      </div>
      <section className="panel bundle">
        <dl>
          <dt>Service</dt>
          <dd>{view.provider_name}</dd>
          <dt>Account name</dt>
          <dd>{view.label}</dd>
          <dt>Account email or ID</dt>
          <dd>{view.external_identity}</dd>
          <dt>Key fingerprint</dt>
          <dd>
            <code>{view.fingerprint}</code>
            <small> Compare it with the one the computer printed.</small>
          </dd>
        </dl>
        {view.state === 'approved' && (
          <div role="status" className="bundleOutcome">
            <h2>Added as a connection for the whole organization.</h2>
            <p>Give an agent access to it from Connections.</p>
          </div>
        )}
        {view.state === 'refused' && (
          <div role="status" className="bundleOutcome">
            <h2>You refused this key. Nothing was added, and the key was discarded.</h2>
          </div>
        )}
        {view.state === 'expired' && (
          <div role="status" className="bundleOutcome">
            <h2>This deposit expired. Nothing was added, and the key was discarded.</h2>
            <p>It ended {when(view.expires_at)}. Ask the computer to send it again.</p>
          </div>
        )}
        {view.state === 'open' && (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void act('approve', { shown_fingerprint: view.fingerprint })
            }}
          >
            {view.host_removed && (
              <p role="alert">
                The computer that sent it has been removed. This key cannot be added.
              </p>
            )}
            <button className="primary" disabled={busy || view.host_removed}>
              Add connection
            </button>
            <small>
              The key becomes a connection owned by the organization. Agents can use it only through
              access you give. Nothing happens if you leave it: the deposit ends{' '}
              {when(view.expires_at)} and the key is discarded.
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
      </section>
    </>
  )
}
