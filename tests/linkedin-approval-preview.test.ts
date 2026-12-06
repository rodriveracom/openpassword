import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ApprovalPreview } from '../app/approval-preview.tsx'

const request = {
  author: 'urn:li:person:example',
  commentary: 'First line\n<script>example</script>\n' + 'a'.repeat(3000) + '\nLast line',
  visibility: 'PUBLIC',
  distribution: { feedDistribution: 'MAIN_FEED' },
  lifecycleState: 'PUBLISHED',
}

const render = (operation: string, value: unknown) =>
  renderToStaticMarkup(createElement(ApprovalPreview, { operation, value }))

test('LinkedIn approvals show every line of commentary and the requested posting settings', () => {
  const html = render('linkedin.post', request)
  assert.match(html, /Requested author.*urn:li:person:example/)
  assert.match(html, /Visibility.*PUBLIC/)
  assert.match(html, /Distribution.*MAIN_FEED/s)
  assert.match(html, /Publication state.*PUBLISHED/)
  const escapedCommentary = request.commentary.replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  assert.ok(
    html.includes('<dt>Post commentary</dt><dd><pre><bdi>' + escapedCommentary + '</bdi></pre></dd>'),
  )
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /Review exact request/)
})

test('incomplete LinkedIn approvals and other operations retain the stored JSON view', () => {
  const incomplete = { commentary: 'Older preview' }
  assert.match(render('linkedin.post', incomplete), /Older preview/)
  assert.doesNotMatch(render('linkedin.post', incomplete), /Requested author/)
  assert.doesNotMatch(render('other.post', request), /Requested author/)
})
