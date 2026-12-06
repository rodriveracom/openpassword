// The approvals one grant asked for, as that grant may see them: no preview, digest, account or payload.
// Approvals do not expire. Runs consumed by a standing draft approval never waited for a person and are not listed.
import type { DatabaseSync } from 'node:sqlite'

export type ApprovalState = 'waiting' | 'approved' | 'declined' | 'executed'

const lines: Record<ApprovalState, (decided: string) => string> = {
  waiting: () => 'Waiting for the owner.',
  approved: (at) => `Approved at ${at}. Invoke again with the same key now; it runs once.`,
  declined: (at) => `Declined at ${at}. It will not run.`,
  executed: () => 'Approved and used. Invoke again with the same key for the recorded result.',
}

/** Newest first, at most 50. A request left behind by an earlier connection revision can no longer run and is not
 * listed, and neither is one that was withdrawn without being declined. */
export function approvalLines(
  db: DatabaseSync,
  scope: { tenant: string; actor: string; connection: string; revision: number },
  key?: string,
) {
  const rows = db
    .prepare(
      `WITH decided AS (
        SELECT subject, action, at FROM events
        WHERE tenant=:tenant AND action IN ('Request approved','Request denied')
          AND subject IN (SELECT id FROM runs WHERE tenant=:tenant AND actor=:actor AND conn=:connection)
      )
      SELECT r.id, r.op, r.idem, r.state, d.at FROM runs r LEFT JOIN decided d ON d.subject=r.id
      WHERE r.tenant=:tenant AND r.actor=:actor AND r.conn=:connection AND (:key IS NULL OR r.idem=:key)
        AND CASE
          WHEN r.state IN ('pending','approved') THEN r.revision=:revision
          WHEN r.state='denied' THEN d.action IS 'Request denied'
          ELSE d.action IS 'Request approved'
        END
      ORDER BY r.created DESC, r.rowid DESC LIMIT 50`,
    )
    .all({ ...scope, key: key ?? null })
  return rows.map((row) => {
    const state: ApprovalState =
      row.state === 'pending'
        ? 'waiting'
        : row.state === 'approved'
          ? 'approved'
          : row.state === 'denied'
            ? 'declined'
            : 'executed'
    // A decision still being applied leaves the run waiting; it has no decision time until it is.
    const at =
      state === 'waiting' || row.at == null ? null : new Date(Number(row.at)).toISOString()
    return {
      approval_id: String(row.id),
      state,
      operation_id: String(row.op),
      connection_id: scope.connection,
      idempotency_key: String(row.idem),
      decided_at: at,
      line: lines[state](at ? at.slice(11, 19) + 'Z' : '-'),
    }
  })
}
