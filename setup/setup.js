'use strict'

const $ = (id) => document.getElementById(id)
const PERMS = ['apps', 'files', 'screen', 'admin', 'phone']
let configuredBefore = false

function option(host, type, name, value, text, checked) {
  const label = document.createElement('label')
  const input = document.createElement('input')
  input.type = type
  input.name = name
  input.value = value
  input.checked = checked
  const span = document.createElement('span')
  span.textContent = text
  label.append(input, span)
  host.append(label)
}

/** Screen control and administrator requests ride on the app controls. */
function linkPerms() {
  const on = $('p-apps').checked
  for (const id of ['p-screen', 'p-admin']) {
    $(id).disabled = !on
    if (!on) $(id).checked = false
    $(id).closest('.perm').classList.toggle('disabled', !on)
  }
}

async function load() {
  const res = await fetch('/api/setup').then((r) => r.json()).catch(() => null)
  if (!res?.ok) {
    $('error').textContent = 'The settings could not be loaded. Restart Vesper from the tray icon.'
    return
  }
  if (res.dev) {
    $('sub').textContent = 'This copy is set up with a .env.local file'
    $('form').hidden = true
    return
  }
  const s = res.settings
  configuredBefore = res.configured
  if (configuredBefore) {
    $('sub').textContent = 'Settings'
    $('save').textContent = 'Save and restart Vesper'
    document.title = 'Vesper — Settings'
  }
  $('name').value = s.name
  $('location').value = s.location
  for (const r of document.querySelectorAll('input[name=address]')) r.checked = r.value === s.address
  $('keyHint').textContent = s.apiKeyHint ? `Saved key: ${s.apiKeyHint}. Leave blank to keep it.` : ''
  $('geminiHint').textContent = s.geminiKeyHint ? `Saved key: ${s.geminiKeyHint}. Leave blank to keep it.` : ''
  hasKey = { free: Boolean(s.geminiKeyHint), paid: Boolean(s.apiKeyHint) }
  const fill = (select, list, chosen) => {
    for (const [id, text] of Object.entries(list)) {
      const o = document.createElement('option')
      o.value = id
      o.textContent = text
      o.selected = id === chosen
      select.append(o)
    }
  }
  fill($('model'), s.models, s.model)
  fill($('geminiModel'), s.geminiModels, s.geminiModel)
  for (const r of document.querySelectorAll('input[name=plan]')) r.checked = r.value === s.plan
  showPlan()
  for (const [id, text] of Object.entries(s.voices)) option($('voices'), 'radio', 'voice', id, text, id === s.voice)
  for (const p of PERMS) $(`p-${p}`).checked = Boolean(s.permissions[p])
  $('startup').checked = s.startWithWindows
  $('phone-secure').checked = s.phoneSecure
  linkPhone()
  linkPerms()
}

$('p-apps').addEventListener('change', linkPerms)

/** The secure address only means something with the phone link on. */
function linkPhone() {
  const on = $('p-phone').checked
  $('phone-secure').disabled = !on
  $('phone-secure').closest('.perm').classList.toggle('disabled', !on)
}
$('p-phone').addEventListener('change', linkPhone)

/** Which keys are already saved, so a blank box means "keep it". */
let hasKey = { free: false, paid: false }
const plan = () => document.querySelector('input[name=plan]:checked')?.value ?? 'free'

/** Only the chosen plan's key and model are shown. */
function showPlan() {
  $('free-fields').hidden = plan() !== 'free'
  $('paid-fields').hidden = plan() !== 'paid'
}
for (const r of document.querySelectorAll('input[name=plan]')) r.addEventListener('change', showPlan)

/**
 * The risky permissions are asked about once more, in plain words, at the
 * moment they are switched on.
 */
const WARN = {
  'p-files':
    'With this on, Vesper can delete or change any of your files and run any command your account can. ' +
    'A misheard request or a malicious web page could cause real damage. Turn it on?',
  'p-screen': 'With this on, Vesper can click and type in any program you have open. Turn it on?',
}
for (const [id, message] of Object.entries(WARN)) {
  $(id).addEventListener('change', (e) => {
    if (e.target.checked && !confirm(message)) e.target.checked = false
  })
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault()
  for (const el of document.querySelectorAll('.bad-field')) el.classList.remove('bad-field')
  $('error').textContent = ''
  const body = {
    name: $('name').value,
    location: $('location').value,
    address: document.querySelector('input[name=address]:checked')?.value ?? 'name',
    plan: plan(),
    apiKey: $('apiKey').value.trim(),
    model: $('model').value,
    geminiKey: $('geminiKey').value.trim(),
    geminiModel: $('geminiModel').value,
    voice: document.querySelector('input[name=voice]:checked')?.value ?? 'george',
    permissions: Object.fromEntries(PERMS.map((p) => [p, $(`p-${p}`).checked])),
    startWithWindows: $('startup').checked,
    phoneSecure: $('p-phone').checked && $('phone-secure').checked,
  }
  if (!body.name.trim()) {
    $('name').classList.add('bad-field')
    $('error').textContent = 'Tell Vesper what to call you.'
    return
  }
  if (body.plan === 'free' && !body.geminiKey && !hasKey.free) {
    $('geminiKey').classList.add('bad-field')
    $('error').textContent = 'The free plan needs a Gemini API key. Getting one takes a minute — see the link above.'
    return
  }
  if (body.plan === 'paid' && !body.apiKey && !hasKey.paid) {
    $('apiKey').classList.add('bad-field')
    $('error').textContent = 'The paid plan needs an Anthropic API key.'
    return
  }
  $('save').disabled = true
  $('save').textContent = 'Checking…'
  let res
  try {
    res = await fetch('/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then((r) => r.json())
  } catch {
    res = { ok: false, message: 'Vesper did not answer. Try again.' }
  }
  if (!res.ok) {
    $('save').disabled = false
    $('save').textContent = configuredBefore ? 'Save and restart Vesper' : 'Save and start Vesper'
    if (res.field && $(res.field)) $(res.field).classList.add('bad-field')
    $('error').textContent = res.message ?? 'That did not work.'
    return
  }
  $('apiKey').value = ''
  $('geminiKey').value = ''
  $('form').hidden = true
  $('starting').hidden = false
  for (let i = 0; i < 120; i++) {
    const state = await fetch('/api/setup/state').then((r) => r.json()).catch(() => null)
    if (state?.running) {
      $('startingText').textContent = 'Ready.'
      await wait(400)
      location.href = '/?shell=1'
      return
    }
    await wait(500)
  }
  $('startingText').textContent = 'Vesper is taking a long time to start. Use "Open log" in the tray menu to see why.'
})

load()
