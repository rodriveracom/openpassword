import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildRequest } from '../packages/connectors/index.ts'
import { oauthConfig } from '../server/oauth.ts'
const build = (op: string, args: Record<string, unknown>) =>
  buildRequest('google_workspace', op, args, 'example-token')
test('YouTube playlist and video routes are fixed and reject undeclared fields', () => {
  const list = build('youtube.playlists.list', { part: 'snippet', mine: 'true' })
  assert.equal(
    String(list.url),
    'https://www.googleapis.com/youtube/v3/playlists?part=snippet&mine=true',
  )
  const made = build('youtube.playlists.create', {
    part: 'snippet,status',
    snippet: { title: 'Attention Architectures' },
    status: { privacyStatus: 'private' },
  })
  assert.equal(made.init.method, 'POST')
  const added = build('youtube.playlist_items.insert', {
    part: 'snippet',
    snippet: { playlistId: 'PL1', resourceId: { kind: 'youtube#video', videoId: 'abcdefghijk' } },
  })
  assert.equal(added.init.method, 'POST')
  assert.equal(build('youtube.videos.list', { part: 'status', id: 'abcdefghijk' }).init.method, 'GET')
  assert.equal(
    build('youtube.videos.update', {
      part: 'snippet',
      id: 'abcdefghijk',
      snippet: { title: 'Title', categoryId: '27' },
    }).init.method,
    'PUT',
  )
  assert.throws(() => build('youtube.playlists.create', { part: 'snippet', url: 'https://example.com' }))
  assert.throws(() => build('youtube.videos.update', { part: 'snippet', id: 'abcdefghijk' }))
})
test('The youtube scope is accepted for a Google connection', () => {
  const parsed = oauthConfig.parse({
    client_id: 'example-client',
    client_secret: 'example-secret',
    scope: 'https://www.googleapis.com/auth/youtube',
    label: 'Channel',
  })
  assert.equal(parsed.scope, 'https://www.googleapis.com/auth/youtube')
})
