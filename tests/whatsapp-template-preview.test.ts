import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ApprovalPreview } from '../app/approval-preview.tsx'

const render = (operation: string, value: unknown) =>
  renderToStaticMarkup(createElement(ApprovalPreview, { operation, value }))
const request = {
  from: 'whatsapp:+12025550100',
  to: 'whatsapp:+12025550101',
  content_sid: 'HX' + '0'.repeat(32),
  variables: { name: '<b>Ada</b>', '1': 'Tuesday' },
}

test('template sends show the sender, recipient, template and every variable', () => {
  const html = render('twilio.messages.send_template', request)
  assert.match(html, /<dt>From<\/dt><dd><bdi>whatsapp:\+12025550100<\/bdi>/)
  assert.match(html, /<dt>To<\/dt><dd><bdi>whatsapp:\+12025550101<\/bdi>/)
  assert.match(html, /<dt>Template<\/dt><dd><bdi>HX0{32}<\/bdi>.*Listed by you on this connection/)
  // Variables are listed by name, and their text is shown escaped, never interpreted.
  assert.ok(html.indexOf('<dt>1</dt>') < html.indexOf('<dt>name</dt>'))
  assert.match(html, /&lt;b&gt;Ada&lt;\/b&gt;/)
  assert.doesNotMatch(html, /<b>Ada<\/b>/)
  assert.match(html, /Review exact request/)
})

test('a template send without variables says so', () => {
  const { variables, ...plain } = request
  assert.match(render('twilio.messages.send_template', plain), /<dt>Variables<\/dt><dd>None<\/dd>/)
})

test('incomplete template previews and other operations keep the stored JSON view', () => {
  const { from, ...unsent } = request
  assert.doesNotMatch(render('twilio.messages.send_template', unsent), /<dt>From<\/dt>/)
  assert.doesNotMatch(render('twilio.messages.send', request), /<dt>Template<\/dt>/)
})

test('a template the owner named on the connection is shown by that name', () => {
  const html = render('twilio.messages.send_template', { ...request, template_name: 'Appointment reminder' })
  assert.match(html, /<dt>Template<\/dt><dd><bdi>Appointment reminder<\/bdi> · <bdi>HX0{32}<\/bdi>/)
})

