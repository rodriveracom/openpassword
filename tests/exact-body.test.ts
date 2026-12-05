import test from 'node:test'
import assert from 'node:assert/strict'
import { exactText } from '../server/exact-body.ts'

// The comparison with the validated value is the identity here: only the reading of the bytes is under test.
const read = (text: string) => exactText(Buffer.from(text), JSON.parse(text), JSON.stringify)

test('numbers the broker reads exactly are forwarded as written', () => {
  for (const number of ['0', '-0', '1', '1.0', '0.1', '-2.5', '1e2', '1E+2', '100e-2', '9007199254740992', '1e21', '0.000001'])
    assert.equal(read('{"schema":{"minimum":' + number + '}}'), '{"schema":{"minimum":' + number + '}}')
})

test('a number the broker would round, or could not hold, is refused', () => {
  for (const number of ['9007199254740993', '12345678901234567890', '0.1000000000000000000001', '1e400', '-1e400', '1e-400'])
    assert.throws(() => read('{"schema":{"minimum":' + number + '}}'), /held exactly/, number)
  assert.throws(() => read('{"a":[[1,2],[3,9007199254740993]]}'), /held exactly/)
  // Digits inside a string are text.
  read('{"content":"9007199254740993 and 1e400"}')
})
