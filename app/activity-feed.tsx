'use client'
import { useEffect, useState } from 'react'

type Event = { id: number; action: string; actor: string; subject: string; at: number }

// Follows the workspace's activity by long-polling until `signal` aborts. `onEvents` gets each page of new events,
// newest first, and `first` says whether it is the initial page; `onStatus` gets the connection state in words.
// A signed-out or switched session reloads the page.
export function watchActivity(
  signal: AbortSignal,
  onEvents: (events: Event[], first: boolean) => void,
  onStatus: (status: string) => void = () => {},
) {
  let retry: ReturnType<typeof setTimeout>
  signal.addEventListener('abort', () => clearTimeout(retry))
  void (async () => {
    let cursor: number | undefined
    let delay = 500
    while (!signal.aborted) {
      try {
        const response = await fetch(
          '/api/admin/activity' + (cursor === undefined ? '' : '?after=' + cursor),
          { cache: 'no-store', signal },
        )
        if (response.status === 401 || response.status === 409) {
          location.reload()
          return
        }
        if (!response.ok) {
          const updating = response.status === 503 && response.headers.has('retry-after')
          throw Error(updating ? 'Server updating · reconnecting…' : 'Reconnecting…')
        }
        const page = await response.json()
        if (signal.aborted) return
        const first = cursor === undefined
        cursor = page.cursor
        onEvents((page.events as Event[]).reverse(), first)
        onStatus('Live')
        delay = 500
      } catch (error) {
        if (signal.aborted) return
        onStatus(
          error instanceof Error && error.message.startsWith('Server updating')
            ? error.message
            : 'Reconnecting…',
        )
        await new Promise<void>((resolve) => {
          retry = setTimeout(resolve, delay + Math.random() * 250)
        })
        delay = Math.min(delay * 2, 10000)
      }
    }
  })()
}

// onNew runs when events arrive after the first page, so the rest of the page can refresh what it shows.
export function ActivityFeed({ query, onNew }: { query: string; onNew?: () => void }) {
  const [events, setEvents] = useState<Event[]>([])
  const [status, setStatus] = useState('Connecting…')
  useEffect(() => {
    const controller = new AbortController()
    watchActivity(
      controller.signal,
      (rows, first) => {
        if (!first && rows.length) onNew?.()
        if (rows.length) setEvents((previous) => [...rows, ...previous].slice(0, 100))
      },
      setStatus,
    )
    return () => controller.abort()
  }, [])
  const visible = events.filter((e) =>
    [e.action, e.actor, e.subject].join(' ').toLowerCase().includes(query.toLowerCase()),
  )
  return (
    <>
      <small className="feedStatus" role="status">
        {status}
      </small>
      {visible.map((e) => (
        <article key={e.id}>
          <div className="grow">
            <strong>{e.action}</strong>
            <small>
              {e.actor} · {e.subject}
            </small>
          </div>
          <time dateTime={new Date(e.at).toISOString()}>
            {new Date(e.at)
              .toISOString()
              .replace('T', ' ')
              .replace(/\.\d{3}Z$/, ' UTC')}
          </time>
        </article>
      ))}
      {!visible.length && <p>{query ? 'No matching events.' : 'Waiting for activity.'}</p>}
    </>
  )
}
