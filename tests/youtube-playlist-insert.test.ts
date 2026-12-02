import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { service } from '../server/service.ts'

// Adding a video to a playlist, through the broker. The owner listed two playlists on the connection; one is private
// and one is public. Synthetic data only.
const op = 'youtube.playlist_items.insert'
const video = 'abcdefghijk'
const insert = (playlistId: string, extra: object = {}) => ({
  part: 'snippet',
  snippet: { playlistId, resourceId: { kind: 'youtube#video', videoId: video }, ...extra },
})

async function broker(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'op-playlist-'))
  const calls: { method: string; url: string }[] = []
  const status: Record<string, string> = { PLprivate1: 'private', PLpublic01: 'public' }
  const api = service(dir, undefined, async (u, init) => {
    const url = new URL(String(u))
    calls.push({ method: init?.method ?? 'GET', url: url.href })
    if (url.pathname.endsWith('/playlists'))
      return Response.json({ items: [{ status: { privacyStatus: status[url.searchParams.get('id') ?? ''] } }] })
    return Response.json({ id: 'item-1' })
  })
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const login = await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const c = (
    await post(
      '/admin/connections',
      {
        provider: 'google_workspace',
        label: 'Channel',
        external_identity: 'example',
        secret: 'test-secret',
        resources: ['playlist:PLprivate1', 'playlist:PLpublic01'],
      },
      h,
    )
  ).json()
  const g = (
    await post('/admin/grants', { label: 'Editor', connection_id: c.connection_id, operations: [op], hours: 1 }, h)
  ).json()
  const headers = { 'openpassword-protocol-version': '1', authorization: 'Bearer ' + g.access_token }
  const invoke = (args: object, key: string) =>
    post(
      '/v1/operations/' + op + ':invoke',
      { connection_id: c.connection_id, operation_id: op, arguments: args, idempotency_key: key },
      headers,
    )
  // The insert is a change, so the owner approves it, and the same call is then made again.
  async function approved(args: object, key: string) {
    const first = (await invoke(args, key)).json()
    assert.equal(first.status, 'approval_required')
    assert.equal((await post('/admin/approvals/' + first.execution_id, { approve: true }, h)).statusCode, 200)
    return (await invoke(args, key)).json()
  }
  return { calls, invoke, approved }
}

test('a video is added to a listed playlist that is private', async (t) => {
  const b = await broker(t)
  const done = await b.approved(insert('PLprivate1'), 'private-1')
  assert.equal(done.status, 'confirmed', JSON.stringify(done))
  // The destination was read first, with the playlist named in the request, then the video was added.
  assert.deepEqual(
    b.calls.map((x) => [x.method, new URL(x.url).pathname]),
    [
      ['GET', '/youtube/v3/playlists'],
      ['POST', '/youtube/v3/playlistItems'],
    ],
  )
  const read = new URL(b.calls[0].url)
  assert.equal(read.searchParams.get('id'), 'PLprivate1')
  assert.equal(read.searchParams.get('part'), 'status')
})

test('a listed playlist that is public is refused, and nothing is sent to it', async (t) => {
  const b = await broker(t)
  const done = await b.approved(insert('PLpublic01'), 'public-1')
  assert.notEqual(done.status, 'confirmed')
  assert.deepEqual(
    b.calls.map((x) => [x.method, new URL(x.url).pathname]),
    [['GET', '/youtube/v3/playlists']],
  )
})

test('a playlist the owner did not list is refused before any call to the provider', async (t) => {
  const b = await broker(t)
  const refused = await b.invoke(insert('PLunlisted'), 'unlisted-1')
  assert.equal(refused.statusCode, 403)
  assert.deepEqual(b.calls, [])
})

test('a malformed request is refused as invalid, before any call to the provider', async (t) => {
  const b = await broker(t)
  let n = 0
  for (const args of [
    { part: 'snippet', snippet: 'PLprivate1' },
    { part: 'snippet', snippet: { resourceId: { kind: 'youtube#video', videoId: video } } },
    insert('PL private1'),
    insert('PLprivate1/../x'),
    { part: 'snippet', snippet: { playlistId: 'PLprivate1' } },
    { part: 'snippet', snippet: { playlistId: 'PLprivate1', resourceId: { kind: 'youtube#channel', videoId: video } } },
    { part: 'snippet', snippet: { playlistId: 'PLprivate1', resourceId: { kind: 'youtube#video', videoId: 'short' } } },
    { part: 'snippet', snippet: { playlistId: 7, resourceId: { kind: 'youtube#video', videoId: video } } },
  ])
    assert.equal((await b.invoke(args, 'bad-key-0000' + n++)).statusCode, 422, JSON.stringify(args))
  assert.deepEqual(b.calls, [])
})
