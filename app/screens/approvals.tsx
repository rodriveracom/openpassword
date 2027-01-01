// Approvals: everything that waits for the owner's yes or no.
import type { ReactNode } from 'react'
import { ShieldCheck } from 'lucide-react'
import type { DepositView } from '../../contracts/console/approval-views'
import { describeAction } from '../action-words'
import { requestAnchor } from '../activity-names'
import { request } from '../console/api'
import { actionButton as btn } from '../console/parts'
import type { Approval, Workspace } from '../console/types'
import { KeyAccess } from '../key-access'
import { ServiceAsk } from '../service-asks'
import { BudgetAskCard } from '../service-budget'
import { useServices } from '../services'
import { McpCallCard } from '../service-calls'
import { ApiCallCard } from '../api-calls'

export function Approvals({
  create,
  w,
  linked,
  given,
  busy,
  work,
  load,
  includes,
  depositCard,
  approvalCard,
  give,
  said,
}: {
  create?: (category: string) => void
  w: Workspace
  linked: string
  given: string
  busy: boolean
  work: (f: () => Promise<void>) => Promise<void>
  load: () => Promise<Workspace>
  includes: (...values: string[]) => boolean
  depositCard: (d: DepositView) => ReactNode
  approvalCard: (a: Approval) => ReactNode
  give: (request: string) => void
  said: (text: string) => void
}) {
  // Pairing requests wait for the same people as everything else here; a viewer answers none of them.
  const pairing = w.role === 'viewer' ? [] : w.requests
  const asked = w.service_requests ?? []
  const calls = w.mcp_calls ?? []
  const apiCalls = w.api_calls ?? []
  const money = w.budget_requests ?? []
  // The services are read for their tools, and again whenever what is asked changes.
  const services = useServices(request, asked.length > 0, asked.map((a) => a.server_id + a.grant_id).join())
  return (
    <>
      {linked &&
        !given &&
        !w.approvals.some((a) => a.id === linked) && (
          <p role="status">
            That request is not waiting here. It may have been decided or have expired, or
            it may belong to another workspace or to a connection your account cannot
            approve: check which workspace you are in. Anything waiting here is below.
          </p>
        )}
      {w.role === 'owner' && (
        <KeyAccess create={create} busy={busy} request={request} work={work} reload={load} />
      )}
      {asked.map((a) => {
        const service = services.servers?.find((s) => s.id === a.server_id)
        return (
          service && (
            <ServiceAsk
              key={a.server_id + a.grant_id}
              service={service}
              ask={a}
              request={request}
              done={async (text) => {
                said(text)
                await load()
                await services.load()
              }}
            />
          )
        )
      })}
      {money.map((a) => (
        <BudgetAskCard
          key={a.server_id + a.grant_id + a.created}
          ask={a}
          request={request}
          done={async (text) => {
            said(text)
            await load()
          }}
        />
      ))}
      {calls.map((c) => (
        <McpCallCard
          key={c.id}
          call={c}
          request={request}
          done={async (text) => {
            said(text)
            await load()
          }}
        />
      ))}
      {apiCalls.map((c) => (
        <ApiCallCard
          key={c.id}
          call={c}
          request={request}
          done={async (text) => {
            said(text)
            await load()
          }}
        />
      ))}
      {pairing.map((r) => (
        <article key={r.id} id={requestAnchor(r.id)}>
          <div className="grow">
            <strong>{r.label} asks for access</strong>
            <small>
              From {r.host} · request {r.id}
            </small>
          </div>
          {btn('Give ' + r.label + ' access', () => give(r.id))}
        </article>
      ))}
      {(w.host_requests ?? []).map((h) => (
          <article key={h.id}>
            <div className="grow">
              <strong>{h.label} is asking to connect again</strong>
              <small>
                <span className="pill warn">Pending</span> It was removed from this
                workspace. Compare the code <code>{h.code}</code> with its terminal.
              </small>
            </div>
            <a className="button" href={'/computers/approve/' + h.id}>
              Review
            </a>
          </article>
        ))}
      {(w.deposits ?? []).map(depositCard)}
      {(w.approvals.length || w.deposits?.length ? (
          w.approvals
            .filter((a) => a.id === linked || includes(a.op, a.id, describeAction(a.op)))
            .sort((a, b) => Number(b.id === linked) - Number(a.id === linked))
            .map(approvalCard)
        ) : w.key_requests?.length || w.host_requests?.length || pairing.length || asked.length || calls.length || apiCalls.length || money.length ? null : (
          <div className="empty">
            <ShieldCheck />
            <h3>No pending requests</h3>
            <p>Agents asking for access, and writes waiting for your yes, appear here.</p>
          </div>
        ))}
    </>
  )
}
