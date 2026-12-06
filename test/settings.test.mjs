// Settings decide what Vesper may do on someone's PC, so the mapping from the
// setup screen to the bridge's switches is checked here.
//
//   node --test test/

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { bridgeEnv, clean, configured, forPage, runtimeConfig, DEFAULTS } = await import('../scripts/settings.mjs')

const KEY = 'sk-ant-api03-' + 'x'.repeat(40)
const GKEY = 'AIza' + 'y'.repeat(35)

test('a new install starts on the free plan, thinking with Gemini on its own key', () => {
  const s = clean({ name: 'Ana', geminiKey: GKEY, apiKey: KEY })
  assert.equal(s.plan, 'free')
  const env = bridgeEnv({ ANTHROPIC_API_KEY: 'inherited', GEMINI_API_KEY: 'inherited' }, s, 'C:\\data')
  assert.equal(env.VESPER_ENGINE, 'gemini')
  assert.equal(env.GEMINI_API_KEY, GKEY)
  // On the free plan no Anthropic key is handed over at all.
  assert.equal(env.ANTHROPIC_API_KEY, undefined)
})

test('switching to paid swaps the engine and the key, and keeps the other key saved', () => {
  const s = clean({ name: 'Ana', geminiKey: GKEY, apiKey: KEY, plan: 'paid' })
  const env = bridgeEnv({}, s, 'C:\\data')
  assert.equal(env.VESPER_ENGINE, 'claude')
  assert.equal(env.ANTHROPIC_API_KEY, KEY)
  assert.equal(env.GEMINI_API_KEY, undefined)
  assert.equal(s.geminiKey, GKEY)
})

test('set up means a name and the key for the chosen plan', () => {
  assert.equal(configured(clean({ name: 'Ana', geminiKey: GKEY })), true)
  assert.equal(configured(clean({ name: 'Ana', apiKey: KEY, plan: 'free' })), false) // free plan, no Gemini key
  assert.equal(configured(clean({ name: 'Ana', apiKey: KEY, plan: 'paid' })), true)
})

test('a fresh install allows opening programs and nothing else', () => {
  const env = bridgeEnv({}, clean({ name: 'Ana', apiKey: KEY, plan: 'paid' }), 'C:\\data')
  assert.equal(env.VESPER_PC_CONTROL, '1')
  for (const off of ['VESPER_ALLOW_WRITES', 'VESPER_FILE_ROOTS', 'VESPER_DESKTOP', 'VESPER_ADMIN', 'VESPER_REMOTE']) {
    assert.equal(env[off], undefined, `${off} should be off by default`)
  }
  assert.equal(DEFAULTS.permissions.files, false)
})

test('nothing inherited can widen what was chosen, or swap in another login', () => {
  const inherited = {
    VESPER_ALLOW_WRITES: '1',
    VESPER_ADMIN: '1',
    ANTHROPIC_API_KEY: 'someone-elses',
    CLAUDE_CODE_OAUTH_TOKEN: 'a-subscription-login',
    PATH: 'C:\\Windows',
  }
  const env = bridgeEnv(inherited, clean({ name: 'Ana', apiKey: KEY, plan: 'paid' }), 'C:\\data')
  assert.equal(env.VESPER_ALLOW_WRITES, undefined)
  assert.equal(env.VESPER_ADMIN, undefined)
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(env.ANTHROPIC_API_KEY, KEY)
  assert.equal(env.PATH, 'C:\\Windows')
})

test('the secure phone address is off unless chosen, and only with the phone link', () => {
  const base = { name: 'Ana', geminiKey: GKEY }
  assert.equal(bridgeEnv({}, clean({ ...base, permissions: { phone: true } }), 'C:\\data').VESPER_REMOTE_HTTPS, undefined)
  assert.equal(bridgeEnv({}, clean({ ...base, phoneSecure: true, permissions: { phone: false } }), 'C:\\data').VESPER_REMOTE_HTTPS, undefined)
  assert.equal(bridgeEnv({}, clean({ ...base, phoneSecure: true, permissions: { phone: true } }), 'C:\\data').VESPER_REMOTE_HTTPS, '1')
})

test('screen control and administrator requests need the app controls', () => {
  const s = clean({ name: 'Ana', apiKey: KEY, permissions: { apps: false, screen: true, admin: true } })
  assert.equal(s.permissions.screen, false)
  assert.equal(s.permissions.admin, false)
  const env = bridgeEnv({}, s, 'C:\\data')
  assert.equal(env.VESPER_DESKTOP, undefined)
  assert.equal(env.VESPER_ADMIN, undefined)
})

test('each permission turns on exactly its own switch', () => {
  const all = { apps: true, files: true, screen: true, admin: true, phone: true }
  const env = bridgeEnv({}, clean({ name: 'Ana', apiKey: KEY, plan: 'paid', permissions: all }), 'C:\\data')
  assert.equal(env.VESPER_ALLOW_WRITES, '1')
  assert.match(env.VESPER_FILE_ROOTS, /^[A-Z]:\\/)
  assert.equal(env.VESPER_DESKTOP, '1')
  assert.equal(env.VESPER_ADMIN, '1')
  assert.equal(env.VESPER_REMOTE, '1')
})

test('unknown fields and bad values are dropped', () => {
  const s = clean({ name: '  Ana\u0007 ', model: 'gpt-9', voice: 'robot', address: 'boss', extra: 'x', permissions: { files: 'yes' } })
  assert.equal(s.name, 'Ana')
  assert.equal(s.model, DEFAULTS.model)
  assert.equal(s.voice, DEFAULTS.voice)
  assert.equal(s.address, DEFAULTS.address)
  assert.equal(s.permissions.files, false)
  assert.equal('extra' in s, false)
})

test('the page never receives the API key', () => {
  const page = forPage(clean({ name: 'Ana', apiKey: KEY, plan: 'paid' }))
  assert.equal(page.apiKey, '')
  assert.ok(!JSON.stringify(page).includes(KEY))
  assert.ok(!runtimeConfig(clean({ name: 'Ana', apiKey: KEY, plan: 'paid' })).includes(KEY))
})

test('"by your name" becomes their name, for the page and the persona', () => {
  const s = clean({ name: 'Ana', apiKey: KEY, plan: 'paid', address: 'name' })
  assert.match(runtimeConfig(s), /"VITE_VESPER_ADDRESS":"Ana"/)
  assert.equal(bridgeEnv({}, s, 'C:\\data').VESPER_ADDRESS, 'Ana')
})

