import { telegramRead, twilioReads } from './connector-reads.js'
import { twilioTemplateSend } from './connector-sends.js'
import { loopEffects, loopsDraftBody } from './loops-draft.js'
import { revolutQuery, expenseQuery, labelQuery } from './revolut.js'
export { checkContactEmail } from './contact-email.js'
import { hiddenCharacters } from './plain-text.js'
export { hiddenCharacters } from './plain-text.js'
import { buildDraft } from './newsletter.js'
import { googleBatch } from './google-batch.js'
export { googleBatch, slideObjectId } from './google-batch.js'
import { sheetsRequest } from './sheets.js'
export { sheetsResult } from './sheets.js'
// Fixed provider routes. Callers supply values only for declared fields.
export type Action = {
  id: string
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  path: string
  query: string[]
  body: string[]
  required: string[]
}
export type Provider = { name: string; group: string; origin: string; actions: Action[] }
function action(
  id: string,
  path: string,
  query = '',
  method: Action['method'] = 'GET',
  body = '',
  required = '',
): Action {
  const fields = (value: string) => value.split(' ').filter(Boolean)
  return { id, method, path, query: fields(query), body: fields(body), required: fields(required) }
}
function provider(name: string, group: string, origin: string, ...actions: Action[]): Provider {
  return { name, group, origin, actions }
}
// One image model for now. The request is built here from the prompt and the aspect ratio alone; the caller supplies
// no other field of it.
export const geminiModels = ['gemini-3.1-flash-image']
export const geminiAspectRatios = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']
const geminiPromptMax = 4000
function geminiCheck(args: Record<string, unknown>) {
  if (typeof args.model !== 'string' || !geminiModels.includes(args.model)) throw Error('Unsupported model')
  // The owner approves the prompt as shown, so nothing in it may be hidden from view.
  if (
    typeof args.prompt !== 'string' ||
    !args.prompt.trim() ||
    args.prompt.length > geminiPromptMax ||
    hiddenCharacters(args.prompt)
  )
    throw Error('Invalid prompt')
  if (
    args.aspect_ratio !== undefined &&
    (typeof args.aspect_ratio !== 'string' || !geminiAspectRatios.includes(args.aspect_ratio))
  )
    throw Error('Unsupported aspect ratio')
  // The API gives one image for one request of these models, so one is all that is made.
  if (args.count !== undefined && args.count !== 1) throw Error('One image per request')
}
function geminiBody(args: Record<string, unknown>) {
  geminiCheck(args)
  return {
    contents: [{ role: 'user', parts: [{ text: args.prompt }] }],
    generationConfig: {
      responseModalities: ['IMAGE'],
      ...(args.aspect_ratio === undefined ? {} : { imageConfig: { aspectRatio: args.aspect_ratio } }),
    },
  }
}
// An edit names images the agent staged first, in order; the broker reads them and puts them in the
// request itself.
export const geminiImageSizes = ['1K', '2K']
export const geminiReferencesMax = 8
export const geminiReferenceId = /^gref_[0-9a-f]{32}$/
export function geminiEditCheck(args: Record<string, unknown>) {
  const fields = ['model', 'prompt', 'references', 'image_size', 'aspect_ratio']
  if (Object.keys(args).some((k) => !fields.includes(k))) throw Error('Invalid arguments')
  geminiCheck(args)
  if (
    args.image_size !== undefined &&
    (typeof args.image_size !== 'string' || !geminiImageSizes.includes(args.image_size))
  )
    throw Error('Unsupported image size')
  const refs = args.references
  if (!Array.isArray(refs) || refs.length < 1 || refs.length > geminiReferencesMax)
    throw Error('Invalid references')
  for (const r of refs)
    if (
      !r ||
      typeof r !== 'object' ||
      Array.isArray(r) ||
      Object.keys(r).length !== 2 ||
      typeof r.reference_id !== 'string' ||
      !geminiReferenceId.test(r.reference_id) ||
      typeof r.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(r.sha256)
    )
      throw Error('Invalid references')
  if (
    new Set(refs.map((r) => r.reference_id)).size !== refs.length ||
    new Set(refs.map((r) => r.sha256)).size !== refs.length
  )
    throw Error('Duplicate references')
  return refs as { reference_id: string; sha256: string }[]
}
function geminiEditBody(args: Record<string, unknown>, images: string[] | undefined) {
  const refs = geminiEditCheck(args)
  if (
    !Array.isArray(images) ||
    images.length !== refs.length ||
    images.some((x) => typeof x !== 'string' || !x || !/^[A-Za-z0-9+/]+={0,2}$/.test(x))
  )
    throw Error('References not resolved')
  return {
    contents: [
      {
        role: 'user',
        parts: [
          { text: args.prompt },
          ...images.map((data) => ({ inlineData: { mimeType: 'image/png', data } })),
        ],
      },
    ],
    generationConfig: {
      responseModalities: ['IMAGE'],
      imageConfig: {
        imageSize: args.image_size ?? '1K',
        ...(args.aspect_ratio === undefined ? {} : { aspectRatio: args.aspect_ratio }),
      },
    },
  }
}
export const providers: Record<string, Provider> = {
  google_workspace: provider(
    'Google Workspace',
    'Productivity',
    'https://www.googleapis.com',
    action(
      'google.gmail.messages.read_page',
      '/gmail/v1/users/me/messages',
      'label_id starts_at ends_at cursor page_size maximum_bytes',
    ),
    action('google.gmail.labels.list', '/gmail/v1/users/me/labels'),
    action(
      'google.gmail.messages.list',
      '/gmail/v1/users/me/messages',
      'pageToken maxResults labelIds q',
    ),
    action('google.gmail.messages.get', '/gmail/v1/users/me/messages/{id}', 'format'),
    action(
      'google.calendar.events.list',
      '/calendar/v3/calendars/{calendar}/events',
      'pageToken timeMin timeMax',
    ),
    action('google.drive.files.list', '/drive/v3/files', 'q fields pageSize pageToken'),
    action('google.drive.files.get', '/drive/v3/files/{id}', 'fields'),
    action('google.docs.get', 'https://docs.googleapis.com/v1/documents/{id}'),
    action('google.slides.get', 'https://slides.googleapis.com/v1/presentations/{id}'),
    action(
      'google.sheets.values.get',
      'https://sheets.googleapis.com/v4/spreadsheets/{id}/values/{range}',
    ),
    action(
      'google.sheets.values.update',
      'https://sheets.googleapis.com/v4/spreadsheets/{id}/values/{range}',
      'valueInputOption',
      'PUT',
      'values',
      'valueInputOption values',
    ),
    action(
      'google.youtube.channels.list',
      '/youtube/v3/channels',
      'part mine id',
      'GET',
      '',
      'part',
    ),
    action('google.youtube.videos.list', '/youtube/v3/videos', 'part id', 'GET', '', 'part id'),
  ),
  github_read: provider(
    'GitHub',
    'Developer tools',
    'https://api.github.com',
    action('github.user.get', '/user'),
    action('github.repos.list', '/user/repos', 'page per_page'),
    action('github.issues.list', '/repos/{owner}/{repo}/issues', 'state page'),
    action('github.pulls.get', '/repos/{owner}/{repo}/pulls/{number}'),
  ),
  notion: provider(
    'Notion',
    'Productivity',
    'https://api.notion.com',
    action('notion.pages.get', '/v1/pages/{id}'),
    action('notion.blocks.children', '/v1/blocks/{id}/children', 'page_size start_cursor'),
  ),
  loops: provider(
    'Loops',
    'Marketing',
    'https://app.loops.so',
    action('loops.lists.list', '/api/v1/lists'),
    action('loops.fields.list', '/api/v1/contacts/properties'),
    action('loops.contacts.find', '/api/v1/contacts/find', 'email userId'),
  ),
  kit: provider(
    'Kit',
    'Marketing',
    'https://api.kit.com',
    action('kit.subscribers.list', '/v4/subscribers', 'after before per_page'),
    action('kit.broadcasts.get', '/v4/broadcasts/{id}'),
    action(
      'kit.broadcasts.create',
      '/v4/broadcasts',
      '',
      'POST',
      'subject content',
      'subject content',
    ),
  ),
  google_gemini: provider(
    'Google Gemini',
    'Model providers',
    'https://generativelanguage.googleapis.com',
    action(
      'gemini.image.generate',
      '/v1beta/models/{model}:generateContent',
      '',
      'POST',
      'prompt aspect_ratio count',
      'prompt',
    ),
    action(
      'gemini.image.edit',
      '/v1beta/models/{model}:generateContent',
      '',
      'POST',
      'prompt references image_size aspect_ratio',
      'prompt references',
    ),
  ),
  hubspot: provider(
    'HubSpot',
    'Marketing',
    'https://api.hubapi.com',
    action('hubspot.contacts.list', '/crm/v3/objects/contacts', 'limit after properties'),
    action('hubspot.emails.get', '/marketing/v3/emails/{id}'),
  ),
  telegram: provider(
    'Telegram',
    'Messaging',
    'https://api.telegram.org',
    action('telegram.bot.get', '/bot~token/getMe'),
    action(telegramRead, '/bot~token/getUpdates', 'after limit'),
    action('telegram.updates', '/bot~token/getUpdates', 'offset limit'),
    action(
      'telegram.send',
      '/bot~token/sendMessage',
      '',
      'POST',
      'chat_id text reply_markup',
      'chat_id text',
    ),
    action(
      'telegram.callback.answer',
      '/bot~token/answerCallbackQuery',
      '',
      'POST',
      'callback_query_id text',
      'callback_query_id',
    ),
  ),
  twilio: provider(
    'Twilio / WhatsApp',
    'Messaging',
    'https://api.twilio.com',
    ...twilioReads.map((id) =>
      id.endsWith('_get')
        ? action(id, '/2010-04-01/Accounts/~account/Messages/{message_sid}.json')
        : action(
            id,
            '/2010-04-01/Accounts/~account/Messages.json',
            id === 'twilio.inbound_list' ? 'after limit sender' : 'to since limit',
          ),
    ),
    action('twilio.messages.list', '/2010-04-01/Accounts/~account/Messages.json', 'PageSize'),
    action(
      'twilio.messages.send',
      '/2010-04-01/Accounts/~account/Messages.json',
      '',
      'POST',
      'To From Body',
      'To From Body',
    ),
    action(
      twilioTemplateSend,
      '/2010-04-01/Accounts/~account/Messages.json',
      '',
      'POST',
      'to content_sid variables',
      'to content_sid',
    ),
  ),
  bluesky: provider(
    'Bluesky',
    'Publishing',
    'https://bsky.social',
    action('bluesky.profile', '/xrpc/app.bsky.actor.getProfile', 'actor', 'GET', '', 'actor'),
    action('bluesky.timeline', '/xrpc/app.bsky.feed.getTimeline', 'limit cursor'),
  ),
  mastodon: provider(
    'Mastodon.social',
    'Publishing',
    'https://mastodon.social',
    action('mastodon.account', '/api/v1/accounts/verify_credentials'),
    action('mastodon.publish', '/api/v1/statuses', '', 'POST', 'status visibility', 'status'),
  ),
  x: provider(
    'X',
    'Publishing',
    'https://api.x.com',
    action('x.me', '/2/users/me'),
    action('x.publish', '/2/tweets', '', 'POST', 'text reply media', 'text'),
  ),
  tiktok: provider(
    'TikTok',
    'Publishing',
    'https://open.tiktokapis.com',
    action('tiktok.creator_info', '/v2/post/publish/creator_info/query/', '', 'POST'),
    action(
      'tiktok.inbox',
      '/v2/post/publish/inbox/video/init/',
      '',
      'POST',
      'video_url',
      'video_url',
    ),
    action(
      'tiktok.publish',
      '/v2/post/publish/video/init/',
      '',
      'POST',
      'video_url title privacy_level',
      'video_url title privacy_level',
    ),
    action(
      'tiktok.status',
      '/v2/post/publish/status/fetch/',
      '',
      'POST',
      'publish_id',
      'publish_id',
    ),
  ),
  linkedin: provider(
    'LinkedIn',
    'Publishing',
    'https://api.linkedin.com',
    action('linkedin.me', '/v2/userinfo'),
  ),
  instagram: provider(
    'Instagram',
    'Publishing',
    'https://graph.facebook.com',
    action('instagram.media', '/v22.0/{id}/media', 'fields after'),
    action(
      'instagram.publish',
      '/v22.0/{id}/media_publish',
      '',
      'POST',
      'creation_id',
      'creation_id',
    ),
  ),
  facebook: provider(
    'Facebook',
    'Publishing',
    'https://graph.facebook.com',
    action('facebook.pages', '/v22.0/me/accounts', 'fields'),
    action('facebook.post', '/v22.0/{id}/feed', '', 'POST', 'message', 'message'),
  ),
  threads: provider(
    'Threads',
    'Publishing',
    'https://graph.threads.net',
    action('threads.profile', '/v1.0/me', 'fields'),
    action(
      'threads.publish',
      '/v1.0/{id}/threads_publish',
      '',
      'POST',
      'creation_id',
      'creation_id',
    ),
  ),
  revolut: provider(
    'Revolut Business',
    'Finance',
    'https://b2b.revolut.com',
    action('revolut.accounts.read', '/api/1.0/accounts'),
    action(
      'revolut.transactions.list',
      '/api/1.0/transactions',
      'account_id from to count type',
      'GET',
      '',
      'account_id',
    ),
  ),
  supabase: provider(
    'Supabase',
    'Developer tools',
    'https://api.supabase.com',
    action('supabase.projects', '/v1/projects'),
  ),
  reddit_read: provider(
    'Reddit',
    'Publishing',
    'https://oauth.reddit.com',
    action('reddit.posts', '/r/{subreddit}/new', 'limit after'),
  ),
  briefing_sources: provider(
    'Briefing sources',
    'Research',
    'https://api.met.no',
    action(
      'briefing.weather',
      '/weatherapi/locationforecast/2.0/compact',
      'lat lon',
      'GET',
      '',
      'lat lon',
    ),
    action('briefing.aircraft', 'https://api.adsb.lol/v2/hex/{hex}'),
    action(
      'briefing.rates',
      'https://data-api.ecb.europa.eu/service/data/EXR/{series}',
      'format startPeriod endPeriod',
    ),
  ),
  ...Object.fromEntries(
    [
      ['openai', 'OpenAI', 'https://api.openai.com/v1'],
      ['openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1'],
      ['moonshot', 'Moonshot', 'https://api.moonshot.ai/v1'],
    ].map(([id, name, origin]) => [
      id,
      provider(
        name,
        'Model providers',
        origin,
        action(id + '.models', '/models'),
        action(
          id + '.chat',
          '/chat/completions',
          '',
          'POST',
          'model messages temperature max_tokens',
          'model messages',
        ),
      ),
    ]),
  ),
}
providers.google_sheets = provider(
  'Google Sheets',
  'Productivity',
  'https://sheets.googleapis.com',
  action('sheets.read_range', '/v4/spreadsheets/{spreadsheet_id}/values/{range}'),
  action(
    'sheets.batch_get',
    '/v4/spreadsheets/{spreadsheet_id}/values:batchGet',
    'ranges',
    'GET',
    '',
    'ranges',
  ),
  action(
    'sheets.append_rows',
    '/v4/spreadsheets/{spreadsheet_id}/values/{range}:append',
    '',
    'POST',
    'rows',
    'rows',
  ),
  action(
    'sheets.update_range',
    '/v4/spreadsheets/{spreadsheet_id}/values/{range}',
    '',
    'PUT',
    'values',
    'values',
  ),
)
// A key for a service OpenPassword does not call. It is kept sealed with its owner and account, so it is no longer
// left in files, but it offers no operation: no grant can name it and no agent can use or read it.
providers.stored_secret = provider('Stored secret (kept, not used by agents)', 'Other', '')
providers.supabase_data = provider(
  'Supabase Database',
  'Developer tools',
  'https://supabase.com',
  action('supabase.rows.read', '/rest/v1/{table}', 'select limit offset order'),
  action(
    'supabase.rows.upsert',
    '/rest/v1/{table}',
    '',
    'POST',
    'row on_conflict',
    'row on_conflict',
  ),
  action('supabase.rows.update', '/rest/v1/{table}', '', 'PATCH', 'row match', 'row match'),
  action('supabase.rows.delete', '/rest/v1/{table}', '', 'DELETE', 'match', 'match'),
  action('supabase.rows.insert', '/rest/v1/{table}', '', 'POST', 'row', 'row'),
)
// Additional fixed routes share the same scope and approval enforcement.
providers.google_workspace.actions.push(
  action(
    'youtube.video.upload_session.create',
    '/upload/youtube/v3/videos',
    '',
    'POST',
    'size_bytes content_sha256 mime_type metadata status notify_subscribers',
    'size_bytes content_sha256 mime_type metadata status',
  ),
  action(
    'youtube.thumbnail.upload_session.create',
    '/upload/youtube/v3/thumbnails/set',
    '',
    'POST',
    'video_id size_bytes content_sha256 mime_type',
    'video_id size_bytes content_sha256 mime_type',
  ),
  action(
    'youtube.caption.upload_session.create',
    '/upload/youtube/v3/captions',
    '',
    'POST',
    'video_id size_bytes content_sha256 mime_type name language',
    'video_id size_bytes content_sha256 mime_type language',
  ),
  action('youtube.videos.list', '/youtube/v3/videos', 'part id'),
  action('youtube.playlists.list', '/youtube/v3/playlists', 'part mine maxResults pageToken'),
  action(
    'youtube.playlists.create',
    '/youtube/v3/playlists',
    'part',
    'POST',
    'snippet status',
    'snippet',
  ),
  action(
    'youtube.playlist_items.insert',
    '/youtube/v3/playlistItems',
    'part',
    'POST',
    'snippet',
    'snippet',
  ),
  action(
    'youtube.videos.update',
    '/youtube/v3/videos',
    'part',
    'PUT',
    'id snippet',
    'id snippet',
  ),
  action(
    'google.drive.replies.list',
    '/drive/v3/files/{id}/comments/{comment}/replies',
    'pageToken pageSize fields includeDeleted',
  ),
  action(
    'google.drive.permissions.create',
    '/drive/v3/files/{id}/permissions',
    'sendNotificationEmail fields',
    'POST',
    'type role emailAddress domain allowFileDiscovery',
    'type role',
  ),
  action('google.drive.files.delete', '/drive/v3/files/{id}', '', 'DELETE'),
  action(
    'google.docs.create',
    'https://docs.googleapis.com/v1/documents',
    '',
    'POST',
    'title',
    'title',
  ),
  action(
    'google.slides.create',
    'https://slides.googleapis.com/v1/presentations',
    '',
    'POST',
    'title',
    'title',
  ),
  action(
    'google.slides.pages.get',
    'https://slides.googleapis.com/v1/presentations/{id}/pages/{page}',
  ),
  action(
    'google.sheets.create',
    'https://sheets.googleapis.com/v4/spreadsheets',
    '',
    'POST',
    'properties sheets',
    'properties',
  ),
  action('google.calendar.events.get', '/calendar/v3/calendars/{calendar}/events/{id}'),
  action(
    'google.calendar.events.update',
    '/calendar/v3/calendars/{calendar}/events/{id}',
    '',
    'PATCH',
    'summary description start end attendees',
  ),
  action(
    'google.calendar.events.delete',
    '/calendar/v3/calendars/{calendar}/events/{id}',
    '',
    'DELETE',
  ),
  action('google.drive.permissions.list', '/drive/v3/files/{id}/permissions', 'pageToken fields'),
  action(
    'google.drive.comments.list',
    '/drive/v3/files/{id}/comments',
    'pageToken fields',
    'GET',
    '',
    'fields',
  ),
  action(
    'google.drive.folder.create',
    '/drive/v3/files',
    '',
    'POST',
    'name mimeType parents',
    'name mimeType',
  ),
  action('google.calendar.events.get', '/calendar/v3/calendars/{calendar}/events/{id}'),
  action(
    'google.calendar.events.create',
    '/calendar/v3/calendars/{calendar}/events',
    '',
    'POST',
    'summary description start end attendees',
    'summary start end',
  ),
  action(
    'google.docs.batch_update',
    'https://docs.googleapis.com/v1/documents/{id}:batchUpdate',
    '',
    'POST',
    'requests writeControl',
    'requests',
  ),
  action(
    'google.slides.batch_update',
    'https://slides.googleapis.com/v1/presentations/{id}:batchUpdate',
    '',
    'POST',
    'requests writeControl',
    'requests',
  ),
  action(
    'google.sheets.get',
    'https://sheets.googleapis.com/v4/spreadsheets/{id}',
    'fields includeGridData',
  ),
  action(
    'google.sheets.batch_update',
    'https://sheets.googleapis.com/v4/spreadsheets/{id}:batchUpdate',
    '',
    'POST',
    'requests',
    'requests',
  ),
  action(
    'google.gmail.attachments.get',
    '/gmail/v1/users/me/messages/{id}/attachments/{attachment}',
  ),
  action(
    'google.youtube.playlists.list',
    '/youtube/v3/playlists',
    'part mine id maxResults pageToken',
    'GET',
    '',
    'part',
  ),
  action(
    'google.youtube.playlist_items.list',
    '/youtube/v3/playlistItems',
    'part playlistId pageToken',
    'GET',
    '',
    'part playlistId',
  ),
  action(
    'google.youtube.video.update',
    '/youtube/v3/videos',
    'part',
    'PUT',
    'id snippet status',
    'part id',
  ),
  action(
    'google.youtube.playlist_items.insert',
    '/youtube/v3/playlistItems',
    'part',
    'POST',
    'snippet',
    'part snippet',
  ),
)
providers.reddit_read.actions.push(
  action('reddit.subreddit.new', '/r/{subreddit}/new', 'limit after'),
)
providers.github_read.actions.push(
  action(
    'github.repos.search',
    '/search/repositories',
    'q sort order per_page page',
    'GET',
    '',
    'q',
  ),
  action('github.repo.get', '/repos/{owner}/{repo}'),
  action('github.releases.list', '/repos/{owner}/{repo}/releases', 'per_page page'),
  action('github.release.latest', '/repos/{owner}/{repo}/releases/latest'),
  action('github.readme.get', '/repos/{owner}/{repo}/readme', 'ref'),
  action('github.repos.get', '/repos/{owner}/{repo}'),
  action('github.users.get', '/users/{login}'),
  action('github.pulls.list', '/repos/{owner}/{repo}/pulls', 'state page per_page'),
  action('github.issues.get', '/repos/{owner}/{repo}/issues/{number}'),
)
providers.notion.actions.push(
  action('notion.users.list', '/v1/users', 'start_cursor page_size'),
  action(
    'notion.pages.create',
    '/v1/pages',
    '',
    'POST',
    'parent properties children',
    'parent properties',
  ),
  action('notion.pages.update', '/v1/pages/{id}', '', 'PATCH', 'properties archived'),
  action('notion.blocks.append', '/v1/blocks/{id}/children', '', 'PATCH', 'children', 'children'),
)
providers.loops.actions.push(
  action(
    loopEffects[0],
    '/api/v1/email-messages/{email_message_id}',
    '',
    'POST',
    'expected_revision_id campaign_id subject preview_text from_name from_email lmx',
    'expected_revision_id campaign_id subject preview_text from_name from_email lmx',
  ),
  action(
    loopEffects[1],
    '/api/v1/campaigns/{campaign_id}',
    '',
    'POST',
    'mailing_list_id audience_segment_id audience_filter',
  ),
  action(
    loopEffects[2],
    '/api/v1/uploads',
    '',
    'POST',
    'content_type content_length sha256',
    'content_type content_length sha256',
  ),
  action(loopEffects[3], '/api/v1/uploads/{email_asset_id}/complete', '', 'POST'),
  action(
    'loops.contacts.import_chunk',
    '/api/v1/contacts/update',
    '',
    'PUT',
    'manifest batch_id index rows',
  ),
  action('loops.contacts.inspect_batch', '/api/v1/contacts', 'batch_id'),
  action('loops.newsletter.inspect_account', '/api/v1/api-key'),
  action('loops.newsletter.get_campaign', '/api/v1/campaigns/{campaign_id}'),
  action('loops.newsletter.get_email_message', '/api/v1/email-messages/{email_message_id}'),
  action('loops.newsletter.list_themes', '/api/v1/themes'),
  action('loops.newsletter.list_mailing_lists', '/api/v1/lists'),
  action('loops.newsletter.create_campaign', '/api/v1/campaigns', '', 'POST', 'name', 'name'),
  action('loops.account.get', '/api/v1/api-key'),
  action('loops.themes.list', '/api/v1/themes', 'cursor'),
  action('loops.campaigns.create', '/api/v1/campaigns', '', 'POST', 'name', 'name'),
  action('loops.campaigns.get', '/api/v1/campaigns/{id}'),
  action('loops.emails.get', '/api/v1/email-messages/{id}'),
  action(
    'loops.emails.update',
    '/api/v1/email-messages/{id}',
    '',
    'POST',
    'expectedRevisionId subject previewText fromName fromEmail lmx',
    'expectedRevisionId',
  ),
)
providers.revolut.actions = [
  action('revolut.business.accounts.list', '/api/1.0/accounts'),
  action(
    'revolut.business.transactions.read_page',
    '/api/1.0/transactions',
    'account_id from to count type',
    'GET',
    '',
    'account_id',
  ),
]
providers.kit.actions.push(
  action(
    'kit.newsletter.inspect_draft',
    '/v4/broadcasts',
    '',
    'GET',
    'creation_execution_id creation_request_digest',
    'creation_execution_id creation_request_digest',
  ),
  action('kit.newsletter.create_draft', '/v4/broadcasts', '', 'POST', 'draft', 'draft'),
  action('kit.subscribers.read_page', '/v4/subscribers', 'after per_page'),
  action('kit.account.get', '/v4/account'),
  action('kit.account.metrics', '/v4/account/email_stats'),
  action('kit.broadcasts.list', '/v4/broadcasts', 'after before per_page'),
  action('kit.broadcasts.metrics', '/v4/broadcasts/{id}/stats'),
  action('kit.broadcasts.clicks', '/v4/broadcasts/{id}/clicks'),
  action('kit.templates.list', '/v4/email_templates', 'after before per_page'),
  action('kit.segments.list', '/v4/segments', 'after before per_page'),
  action('kit.sequences.list', '/v4/sequences', 'after before per_page include'),
  action('kit.sequences.get', '/v4/sequences/{id}', 'include'),
  action('kit.sequence_emails.list', '/v4/sequences/{id}/emails', 'after before include_content'),
  action('kit.sequence_emails.get', '/v4/sequences/{id}/emails/{email}'),
)
providers.hubspot.actions.push(
  action(
    'hubspot.newsletter.inspect_draft',
    '/marketing/emails/2026-03',
    '',
    'GET',
    'creation_execution_id creation_request_digest',
    'creation_execution_id creation_request_digest',
  ),
  action(
    'hubspot.newsletter.read_email_structure',
    '/marketing/emails/2026-03',
    '',
    'GET',
    'creation_execution_id email_id',
  ),
  action(
    'hubspot.newsletter.upload_template_source',
    '/cms/v3/source-code/draft/content',
    '',
    'PUT',
    'files bundle_sha256',
    'files bundle_sha256',
  ),
  action(
    'hubspot.newsletter.publish_template_source',
    '/cms/v3/source-code/published/content',
    '',
    'PUT',
    'paths bundle_sha256',
    'paths bundle_sha256',
  ),
  action(
    'hubspot.newsletter.update_draft',
    '/marketing/emails/2026-03',
    '',
    'PATCH',
    'creation_execution_id draft',
    'creation_execution_id draft',
  ),
  action(
    'hubspot.newsletter.create_draft',
    '/marketing/emails/2026-03',
    '',
    'POST',
    'draft',
    'draft',
  ),
  action('hubspot.emails.list', '/marketing/v3/emails', 'limit after'),
  action(
    'hubspot.emails.create',
    '/marketing/v3/emails',
    '',
    'POST',
    'name subject subscriptionDetails content',
    'name',
  ),
  action('hubspot.emails.update', '/marketing/v3/emails/{id}', '', 'PATCH', 'name subject content'),
  action('hubspot.files.get', '/files/v3/files/{id}'),
)
providers.bluesky.actions.push(
  action('bluesky.post.create', '/xrpc/com.atproto.repo.createRecord', '', 'POST', 'text', 'text'),
  action(
    'bluesky.feed',
    '/xrpc/app.bsky.feed.getAuthorFeed',
    'actor cursor limit',
    'GET',
    '',
    'actor',
  ),
  action(
    'bluesky.post',
    '/xrpc/com.atproto.repo.createRecord',
    '',
    'POST',
    'repo collection record rkey',
    'repo collection record',
  ),
)
providers.threads.actions.push(
  action('threads.container.create', '/v1.0/me/threads', '', 'POST', 'text', 'text'),
  action(
    'threads.container.publish',
    '/v1.0/me/threads_publish',
    '',
    'POST',
    'creation_execution_id',
    'creation_execution_id',
  ),
  action(
    'threads.container.status',
    '/v1.0/me',
    '',
    'GET',
    'creation_execution_id',
    'creation_execution_id',
  ),
  action('threads.status', '/v1.0/{id}', 'fields'),
  action('threads.posts.list', '/v1.0/{id}/threads', 'fields after limit'),
  action(
    'threads.draft',
    '/v1.0/{id}/threads',
    '',
    'POST',
    'media_type text image_url video_url children is_carousel_item alt_text',
    'media_type',
  ),
)
providers.instagram.actions.push(
  action('instagram.status', '/v22.0/{id}', 'fields'),
  action(
    'instagram.media.create',
    '/v22.0/{id}/media',
    '',
    'POST',
    'image_url video_url caption media_type children is_carousel_item alt_text',
  ),
)
providers.linkedin.actions.push(
  action(
    'linkedin.post',
    '/rest/posts',
    '',
    'POST',
    'author commentary visibility distribution lifecycleState',
    'author commentary visibility distribution lifecycleState',
  ),
)
providers.hubspot.actions.push(
  action(
    'hubspot.files.upload_bundle',
    '/files/v3/files',
    '',
    'POST',
    'issue_id files bundle_sha256 template_files update_draft',
    'issue_id files bundle_sha256',
  ),
)
providers.mastodon.actions.push(
  action('mastodon.status.get', '/api/v1/statuses/{id}'),
  action('mastodon.instance', '/api/v2/instance'),
)
providers.x.actions.push(
  action('x.post.get', '/2/tweets/{id}', 'expansions'),
  action('x.user.posts', '/2/users/{id}/tweets', 'pagination_token max_results'),
)
export function buildRequest(
  providerId: string,
  operation: string,
  args: Record<string, unknown>,
  secret: string,
  // Only for gemini.image.edit: the staged images, base64, in the order of `references`.
  images?: string[],
) {
  const p = providers[providerId],
    a = p?.actions.find((x) => x.id === operation)
  if (providerId === 'google_sheets' && a) return sheetsRequest(operation, args, secret)
  if (!a) throw Error('Unknown operation')
  const params = Array.from(a.path.matchAll(/\{(\w+)\}/g), (m) => m[1])
  const allowed = new Set([...params, ...a.query, ...a.body])
  if (
    Object.keys(args).some((k) => !allowed.has(k)) ||
    [...params, ...a.required].some((k) => args[k] == null)
  )
    throw Error('Invalid arguments')
  let path = a.path.replace(/\{(\w+)\}/g, (_, k) => {
    const v = args[k]
    if (
      (typeof v !== 'string' && typeof v !== 'number') ||
      !String(v) ||
      /[/\\\x00-\x1f]/.test(String(v)) ||
      ['.', '..'].includes(String(v))
    )
      throw Error('Invalid path field')
    return encodeURIComponent(String(v))
  })
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'OpenPassword/0.2',
  }
  if (providerId === 'telegram') path = path.replace('~token', encodeURIComponent(secret))
  else if (providerId === 'twilio') {
    const [account, token] = secret.split(':')
    if (!/^AC[0-9a-f]{32}$/i.test(account) || !token) throw Error('Invalid Twilio credential')
    path = path.replace('~account', account)
    headers.Authorization = 'Basic ' + Buffer.from(account + ':' + token).toString('base64')
  } else if (providerId === 'kit') headers['X-Kit-Api-Key'] = secret
  else if (providerId === 'google_gemini') {
    // The key travels only in this header: never in the address, which is logged, and never as a bearer.
    if (!/^[\x21-\x7e]{1,300}$/.test(secret)) throw Error('Invalid Gemini credential')
    headers['x-goog-api-key'] = secret
  }  else if (providerId !== 'briefing_sources') headers.Authorization = 'Bearer ' + secret
  if (providerId === 'notion') headers['Notion-Version'] = '2022-06-28'
  let origin = p.origin
  if (providerId === 'supabase_data') {
    const auth = JSON.parse(secret)
    if (
      !/^[a-z0-9]{20}$/.test(auth.project) ||
      typeof auth.key !== 'string' ||
      !auth.key ||
      !/^\w+$/.test(String(args.table))
    )
      throw Error('Invalid project binding')
    origin = 'https://' + auth.project + '.supabase.co'
    headers.apikey = auth.key
    headers.Authorization = 'Bearer ' + auth.key
  }
  const url = new URL(path.startsWith('https://') ? path : origin + path)
  for (const k of a.query)
    if (args[k] !== undefined) {
      if (!['string', 'number', 'boolean'].includes(typeof args[k]))
        throw Error('Invalid query field')
      url.searchParams.set(
        ['revolut.business.transactions.read_page', 'revolut.transactions.list'].includes(
          operation,
        ) && k === 'account_id'
          ? 'account'
          : k,
        String(args[k]),
      )
    }
  if (providerId === 'supabase_data') {
    const identifier = /^[A-Za-z_][A-Za-z_0-9]{0,62}$/
    const fields = (v: unknown) =>
      typeof v === 'string' && v.split(',').every((x) => identifier.test(x))
    if (args.select !== undefined && args.select !== '*' && !fields(args.select))
      throw Error('Select columns on the bound table')
    if (
      args.order !== undefined &&
      (typeof args.order !== 'string' ||
        !args.order
          .split(',')
          .every((x) =>
            /^[A-Za-z_][A-Za-z_0-9]{0,62}(?:\.(?:asc|desc))?(?:\.nulls(?:first|last))?$/.test(x),
          ))
    )
      throw Error('Invalid sort order')
    for (const [key, max] of [
      ['limit', 1000],
      ['offset', 1000000],
    ] as const) {
      if (args[key] !== undefined && (!/^\d+$/.test(String(args[key])) || Number(args[key]) > max))
        throw Error('Invalid page bounds')
    }
    if (operation.endsWith('.upsert')) {
      if (!fields(args.on_conflict)) throw Error('Invalid conflict columns')
      url.searchParams.set('on_conflict', String(args.on_conflict))
      headers.Prefer = 'resolution=merge-duplicates,return=representation'
    }
    if (operation.endsWith('.update') || operation.endsWith('.delete')) {
      const match = args.match
      if (
        !match ||
        typeof match !== 'object' ||
        Array.isArray(match) ||
        Object.keys(match).length === 0 ||
        Object.keys(match).length > 12
      )
        throw Error('A bounded equality filter is required')
      for (const [field, value] of Object.entries(match)) {
        if (
          !identifier.test(field) ||
          !['boolean', 'string', 'number'].includes(typeof value) ||
          String(value).length > 2048
        )
          throw Error('Invalid filter')
        if (['select', 'order', 'limit', 'offset', 'or', 'and', 'on_conflict'].includes(field))
          throw Error('Reserved filter field')
        url.searchParams.set(field, 'eq.' + String(value))
      }
      headers.Prefer = 'return=representation'
    }
    if (operation.endsWith('.upsert') || operation.endsWith('.update')) {
      const row = args.row
      if (
        !row ||
        typeof row !== 'object' ||
        Array.isArray(row) ||
        !Object.keys(row).length ||
        !Object.keys(row).every((k) => identifier.test(k))
      )
        throw Error('Invalid row')
    }
  }
  if (operation === 'gemini.image.generate') geminiCheck(args)
  if (operation === 'gemini.image.edit') geminiEditCheck(args)
  // Publication is for the operator's own rule: details only, and new playlists stay private.
  if (operation === 'youtube.videos.update') {
    const snippet = args.snippet as Record<string, unknown> | undefined
    if (
      args.part !== 'snippet' ||
      !snippet ||
      typeof snippet !== 'object' ||
      // The provider replaces everything it is given, so every field is stated, never implied.
      typeof snippet.title !== 'string' ||
      typeof snippet.description !== 'string' ||
      typeof snippet.categoryId !== 'string' ||
      !Array.isArray(snippet.tags)
    )
      throw Error('State title, description, categoryId and tags in full')
  }
  if (operation === 'youtube.playlists.create') {
    const status = args.status as { privacyStatus?: unknown } | undefined
    if (args.part !== 'snippet,status' || status?.privacyStatus !== 'private')
      throw Error('New playlists are private')
  }
  if (operation === 'github.repos.search') {
    if (!url.searchParams.has('sort')) url.searchParams.set('sort', 'updated')
    if (!url.searchParams.has('order')) url.searchParams.set('order', 'desc')
  }
  if (operation === 'github.repos.search' || operation === 'github.releases.list') {
    for (const [key, value] of [
      ['page', '1'],
      ['per_page', '30'],
    ])
      if (!url.searchParams.has(key)) url.searchParams.set(key, value)
  }
  if (operation === 'reddit.subreddit.new') {
    url.searchParams.set('raw_json', '1')
    if (!url.searchParams.has('limit')) url.searchParams.set('limit', '25')
  }
  if (operation === 'kit.subscribers.read_page') {
    const n = args.per_page ?? 100
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 100)
      throw Error('Invalid page size')
    url.searchParams.set('per_page', String(n))
  }
  if (operation === 'revolut.expenses.list')
    url.searchParams.set('count', String(expenseQuery.parse(args).count))
  if (['revolut.label_groups.list', 'revolut.labels.list'].includes(operation))
    url.searchParams.set('limit', String(labelQuery.parse(args).limit))
  if (
    ['revolut.business.transactions.read_page', 'revolut.transactions.list'].includes(operation)
  ) {
    revolutQuery.parse(args)
    if (args.count === undefined) url.searchParams.set('count', '100')
    const count = args.count ?? 100
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 1000)
      throw Error('Invalid transaction count')
    url.searchParams.set('count', String(count))
  }
  if (
    operation === 'loops.newsletter.create_campaign' &&
    (typeof args.name !== 'string' ||
      !args.name.trim() ||
      args.name.length > 200 ||
      /[\r\n]/.test(args.name))
  )
    throw Error('Invalid campaign name')
  let data: Record<string, unknown> = [
    'kit.newsletter.create_draft',
    'hubspot.newsletter.create_draft',
    'hubspot.newsletter.update_draft',
  ].includes(operation)
    ? buildDraft(providerId as 'kit' | 'hubspot', args.draft)
    : Object.fromEntries(a.body.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]))
  if (
    operation === 'hubspot.newsletter.update_draft' &&
    !(args.draft && Object.hasOwn(args.draft as object, 'audience'))
  )
    delete data.to
  if (
    [
      'google.docs.batch_update',
      'google.slides.batch_update',
      'google.sheets.batch_update',
    ].includes(operation)
  )
    data.requests = googleBatch(
      operation.split('.')[1] as 'docs' | 'slides' | 'sheets',
      data.requests as Record<string, unknown>[],
    )
  if (operation === 'tiktok.inbox' || operation === 'tiktok.publish') {
    const media = new URL(String(args.video_url))
    if (media.protocol !== 'https:' || media.username || media.password || media.hash)
      throw Error('Invalid video URL')
    const source_info = { source: 'PULL_FROM_URL', video_url: media.href }
    if (operation === 'tiktok.publish') {
      if (
        ![
          'PUBLIC_TO_EVERYONE',
          'MUTUAL_FOLLOW_FRIENDS',
          'FOLLOWER_OF_CREATOR',
          'SELF_ONLY',
        ].includes(String(args.privacy_level)) ||
        typeof args.title !== 'string' ||
        Array.from(args.title).length > 2200
      )
        throw Error('Invalid TikTok publication')
      data = {
        source_info,
        post_info: {
          title: args.title,
          privacy_level: args.privacy_level,
          disable_duet: true,
          disable_comment: true,
          disable_stitch: true,
        },
      }
    } else data = { source_info }
  }
  if (loopEffects.includes(operation)) data = loopsDraftBody(operation, args)
  if (operation === 'gemini.image.generate') data = geminiBody(args)
  if (operation === 'gemini.image.edit') data = geminiEditBody(args, images)
  let body: string | undefined
  if (a.method !== 'GET') {
    const form = providerId === 'twilio'
    headers['Content-Type'] = form ? 'application/x-www-form-urlencoded' : 'application/json'
    body =
      providerId === 'supabase_data'
        ? JSON.stringify(data.row)
        : form
          ? new URLSearchParams(data as Record<string, string>).toString()
          : JSON.stringify(data)
  }
  return {
    url,
    init: {
      method: a.method,
      headers,
      body,
      redirect: 'error' as const,
      signal: AbortSignal.timeout(60000),
    },
  }
}

export { probeMedia, convertMedia, scriptToNotebook, notebookToScript } from './local.js'
export { verifyLoopsWebhook, verifyTwilioWebhook } from './webhooks.js'
