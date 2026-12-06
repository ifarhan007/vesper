// The health check's rules, without a PC: facts in, checks out.
//
//   node --test test/

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { judge, reportText } = await import('../bridge/diagnose.mjs')

const GB = 1024 ** 3
const healthy = {
  disks: [{ name: 'C:', size: 200 * GB, free: 80 * GB }],
  drives: [{ name: 'SSD', health: 'Healthy', media: 'SSD', size: 200 * GB }],
  memory: { totalKb: 8 * 1024 * 1024, freeKb: 4 * 1024 * 1024, bootTime: new Date(Date.now() - 86400000).toISOString() },
  ping: { ms: 20 },
  dns: true,
  adapters: [{ name: 'Ethernet', speed: '100 Mbps' }],
  firewall: [{ name: 'Domain', on: true }, { name: 'Private', on: true }, { name: 'Public', on: true }],
  defender: { antivirus: true, realtime: true, signatureAgeDays: 0, lastQuickScanDays: 1 },
  threats: 0,
  rebootPending: false,
  lastUpdateDays: 10,
  startup: ['One', 'Two'],
  uncleanShutdowns: 0,
  crashes: { count: 0, top: [] },
  diskErrors: 0,
  thermal: 45,
  battery: false,
}
const by = (checks, id) => checks.find((c) => c.id === id)

test('a healthy PC has nothing to report', () => {
  const checks = judge(healthy)
  assert.ok(checks.length >= 12)
  assert.deepEqual(checks.filter((c) => c.status !== 'ok'), [])
})

test('a nearly full drive is a problem, a low one a warning', () => {
  const full = judge({ ...healthy, disks: [{ name: 'D:', size: 112 * GB, free: 3 * GB }] })
  assert.equal(by(full, 'space').status, 'bad')
  assert.match(by(full, 'space').detail, /D: 3 GB free of 112 GB \(3% free\)/)
  const low = judge({ ...healthy, disks: [{ name: 'D:', size: 100 * GB, free: 10 * GB }] })
  assert.equal(by(low, 'space').status, 'warn')
})

test('protection switched off is a problem', () => {
  const checks = judge({
    ...healthy,
    firewall: [{ name: 'Public', on: false }],
    defender: { antivirus: true, realtime: false, signatureAgeDays: 0 },
  })
  assert.equal(by(checks, 'firewall').status, 'bad')
  assert.equal(by(checks, 'defender').status, 'bad')
})

test('what Windows will not say is unavailable, never guessed', () => {
  const checks = judge({ ...healthy, thermal: null, drives: null, defender: null })
  for (const id of ['thermal', 'health', 'defender']) assert.equal(by(checks, id).status, 'unavailable')
})

test('a single value where a list is expected still works', () => {
  // PowerShell's ConvertTo-Json turns a one-item list into the item itself.
  const checks = judge({ ...healthy, disks: healthy.disks[0], startup: 'One', firewall: healthy.firewall[0] })
  assert.equal(by(checks, 'space').status, 'ok')
  assert.match(by(checks, 'startup').summary, /^1 program launch/)
})

test('the spoken summary leads with what is wrong', () => {
  const checks = judge({ ...healthy, uncleanShutdowns: 18 })
  const counts = { ok: 0, warn: 0, bad: 0, unavailable: 0 }
  for (const c of checks) counts[c.status]++
  const text = reportText({ headline: 'x', counts, checks })
  assert.match(text, /\[warn\] Unclean shutdowns: 18 unclean shutdowns/)
  assert.match(text, /Fine: /)
})
