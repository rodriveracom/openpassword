import assert from 'node:assert/strict'
import test from 'node:test'
import { grantSendLimit } from '../app/send-limit.ts'

const template = ['twilio.messages.send_template']
const freeform = ['twilio.messages.send']

test('a grant with template sends must carry a positive daily send limit', () => {
  assert.deepEqual(grantSendLimit(template, '3'), { send_limit: 3 })
  assert.deepEqual(grantSendLimit([...template, ...freeform], ' 1000 '), { send_limit: 1000 })
  assert.throws(() => grantSendLimit(template, ''), /need a daily send limit\./)
  assert.throws(() => grantSendLimit(template, undefined), /need a daily send limit\./)
  assert.throws(() => grantSendLimit(template, '0'), /at least 1/)
})

test('freeform sends may go without a limit, and other grants never carry one', () => {
  assert.deepEqual(grantSendLimit(freeform, ''), {})
  assert.deepEqual(grantSendLimit(freeform, '0'), { send_limit: 0 })
  assert.deepEqual(grantSendLimit(['twilio.outbound_list'], '5'), {})
})

test('a limit that is not a whole number up to 1000 is refused', () => {
  for (const bad of ['1001', '2.5', '-1', 'ten', '1e3'])
    assert.throws(() => grantSendLimit(freeform, bad), /whole number up to 1000/)
})
