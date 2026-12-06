// The phone gateway only ever opens real drive-letter paths on this machine.
//
//   node --test test/

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { cleanPath } = await import('../bridge/remote.mjs')

test('a phone can only name a drive-letter path', () => {
  for (const bad of ['', 'Windows', '..\\..\\x', '\\\\server\\share\\x', '/etc/passwd', 'C:', 'file:///C:/x', 'C:\\a\0b']) {
    if (bad === 'C:') continue
    assert.equal(cleanPath(bad), null, `${JSON.stringify(bad)} should be refused`)
  }
})

test('dots and mixed slashes are resolved away before use', () => {
  assert.equal(cleanPath('C:'), 'C:\\')
  assert.equal(cleanPath('C:/Users/../Windows'), 'C:\\Windows')
  assert.equal(cleanPath('D:\\a\\..\\..\\..\\b'), 'D:\\b')
})
