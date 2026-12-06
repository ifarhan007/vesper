// Key combinations are turned into key codes from a fixed table; anything not
// in it is refused rather than guessed at.
//
//   node --test test/

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { parseKeys, internals } = await import('../bridge/desktop.mjs')

test('known combinations become key codes, held in order', () => {
  assert.deepEqual(parseKeys('ctrl+s'), [0x11, 0x53])
  assert.deepEqual(parseKeys('Ctrl + Shift + T'), [0x11, 0x10, 0x54])
  assert.deepEqual(parseKeys('alt+f4'), [0x12, 0x73])
  assert.deepEqual(parseKeys('enter'), [0x0d])
  assert.deepEqual(parseKeys('down'), [1000 + 0x28])
})

test('anything else is refused', () => {
  for (const bad of ['', 'ctrl+', 'banana', 'ctrl+alt+shift+win+a', 'ctrl+s; calc', 'f13']) {
    assert.equal(parseKeys(bad), null, `${JSON.stringify(bad)} should be refused`)
  }
})

test('a click with no picture to aim at is refused', () => {
  assert.throws(() => internals.toScreen(10, 10), /look at the screen first/)
})
