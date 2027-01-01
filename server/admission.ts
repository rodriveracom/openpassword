// Only synchronous work may run inside the single broker writer. Proof claims
// survive business refusals. No caller gets permission to send before COMMIT.
import { AsyncResource } from 'node:async_hooks'
import type { DatabaseSync } from 'node:sqlite'
import { ZodError } from 'zod'
import { Refusal } from './refusal.ts'

type Job = { weight: number; run: () => () => void; reject: (error: unknown) => void }
export function admissionWriter(
  db: DatabaseSync,
  limit = 32,
  capacity = 256,
  clock = () => performance.now(),
) {
  let queuedBytes = 0
  const pending: Job[] = []
  function drain(followUp = false) {
    const batch = pending.splice(0, limit)
    for (const job of batch) queuedBytes -= job.weight
    if (pending.length) {
      // Admit a second group before dispatch callbacks can monopolize the event loop.
      if (followUp) setImmediate(drain)
      else queueMicrotask(() => drain(true))
    }
    try {
      db.exec('BEGIN IMMEDIATE')
      const finish = batch.map((job) => job.run())
      db.exec('COMMIT')
      for (const deliver of finish) deliver()
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      for (const job of batch) job.reject(error)
    }
  }
  return function enqueue<G, T>(
    authorize: () => G,
    reserve: (grant: G) => T,
    weight = 0,
  ): Promise<T> {
    if (
      pending.length >= capacity ||
      !Number.isSafeInteger(weight) ||
      weight < 0 ||
      queuedBytes + weight > 32 * 1024 * 1024
    )
      return Promise.reject(new Refusal(503, 'Admission queue full'))
    return new Promise<T>((resolve, reject) => {
      const until = clock() + 250
      const run = AsyncResource.bind(() => {
        let debit = false
        db.exec('SAVEPOINT job')
        try {
          if (clock() >= until) throw new Refusal(503, 'Admission queue expired')
          const grant = authorize()
          db.exec('SAVEPOINT debit')
          debit = true
          const value = reserve(grant)
          if (value instanceof Promise) throw Error('Asynchronous admission')
          db.exec('RELEASE debit')
          db.exec('RELEASE job')
          return () => resolve(value)
        } catch (error) {
          // A storage failure fails the whole group. Any other error belongs to the request that raised it.
          if (!db.isTransaction || (error as { code?: unknown })?.code === 'ERR_SQLITE_ERROR')
            throw error
          if (debit) db.exec('ROLLBACK TO debit; RELEASE debit')
          else if (!(error instanceof Refusal || error instanceof ZodError))
            db.exec('ROLLBACK TO job')
          db.exec('RELEASE job')
          return () => reject(error)
        }
      })
      queuedBytes += weight
      pending.push({ run, reject, weight })
      if (pending.length === 1) setImmediate(drain)
    })
  }
}
