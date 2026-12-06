// The PC controls must stay a fixed list of named actions. These check the
// refusals — nothing here opens a window or touches the power state.
//
//   node --test test/

import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.VESPER_PC_CONTROL = '1'
const { pcAction, openWebsite, matchWindows, runElevated, appIcon } = await import('../bridge/pc.mjs')

const OPEN = [
  { handle: '1', title: 'Inbox - Google Chrome', proc: 'chrome', self: false },
  { handle: '2', title: 'Notes on Chrome extensions - Notepad', proc: 'notepad', self: false },
  { handle: '3', title: 'Calculator', proc: 'ApplicationFrameHost', self: false },
  { handle: '4', title: 'VESPER', proc: 'msedge', self: true },
  { handle: '5', title: 'News - Microsoft Edge', proc: 'msedge', self: false },
]
const handles = (name) => matchWindows(OPEN, name).map((w) => w.handle)

test('closing a program means its own windows, not ones that mention it', () => {
  assert.deepEqual(handles('chrome'), ['1'])
  assert.deepEqual(handles('Google Chrome'), ['1'])
  assert.deepEqual(handles('calculator'), ['3'])
  assert.deepEqual(handles('nothing like this'), [])
  assert.deepEqual(handles(''), [])
})

test('VESPER never closes his own window unless asked by name', () => {
  assert.deepEqual(handles('edge'), ['5'])
  assert.deepEqual(handles('all'), ['1', '2', '3', '5'])
  assert.deepEqual(handles('vesper'), ['4'])
})

test('administrator commands are refused unless switched on', async () => {
  // VESPER_ADMIN is not set in this process, so nothing may reach Windows.
  assert.equal((await runElevated('whoami')).ok, false)
})

test('an icon is only ever served by the hash that was issued', async () => {
  assert.equal(await appIcon('..\\..\\Windows\\win.ini'), null)
  assert.equal(await appIcon(''), null)
})

const refused = async (kind, value) => {
  const result = await pcAction(kind, value)
  assert.equal(result.ok, false, `${kind} ${JSON.stringify(value)} should be refused`)
}

test('only plain web addresses are opened', async () => {
  for (const url of [
    'file:///C:/Windows/win.ini',
    'ms-settings://privacy',
    'javascript://alert(1)',
    'C:\\Windows\\System32\\cmd.exe',
    'notepad',
    '',
  ]) {
    assert.equal((await openWebsite(url)).ok, false, `${JSON.stringify(url)} should be refused`)
  }
})

test('folders come from the fixed list, never a path', async () => {
  await refused('folder', 'C:/Windows/System32')
  await refused('folder', '..\\..\\Windows')
})

test('settings pages, power actions and kinds are all closed sets', async () => {
  await refused('settings', 'ms-settings:privacy & calc')
  await refused('power', 'format')
  await refused('power', 'shutdown /s /t 0')
  await refused('volume', 'max; calc')
  await refused('shell', 'calc.exe')
  await refused('window', 'notepad', 'kill -9')
})

test('an application that is not installed is not run', async () => {
  await refused('app', 'zzz not a real app')
  await refused('app', '')
})
