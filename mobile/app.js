/*
 * The phone face of VESPER.
 *
 * Served by the PC's phone gateway (bridge/remote.mjs) and shown inside the
 * Android app, or any browser on the owner's private network. Everything it
 * does goes through that gateway with this phone's pairing token; the phone
 * holds no logic of its own that the PC trusts.
 *
 * Inside the Android app a small native helper is available as
 * `window.Android`: it listens and speaks with the phone's own speech engines
 * and hands downloads to the system. In a plain browser those fall back to
 * what the browser offers, or are simply absent.
 */

'use strict'

const $ = (sel, root = document) => root.querySelector(sel)
const el = (tag, cls, text) => {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text != null) node.textContent = text
  return node
}
const native = window.Android ?? null

const TOKEN_KEY = 'vesper.token'
let token = null
try {
  token = localStorage.getItem(TOKEN_KEY)
} catch {
  /* storage blocked: pair each time */
}

/* ------------------------------------------------------------------ toast */

let toastTimer = 0
function toast(message, bad = false) {
  const box = $('#toast')
  box.textContent = message
  box.className = bad ? 'toast bad' : 'toast'
  box.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (box.hidden = true), bad ? 5000 : 2600)
}

/* -------------------------------------------------------------------- api */

function unpair() {
  token = null
  try {
    localStorage.removeItem(TOKEN_KEY)
  } catch {
    /* nothing stored */
  }
  socket?.close()
  $('#main').hidden = true
  $('#pair').hidden = false
}

async function api(path, options = {}) {
  let res
  try {
    res = await fetch(path, {
      ...options,
      headers: { ...(options.headers ?? {}), authorization: `Bearer ${token}` },
    })
  } catch {
    return { ok: false, message: 'The PC did not answer. Is it on, with VESPER running?' }
  }
  if (res.status === 401) {
    unpair()
    return { ok: false, message: 'This phone is no longer paired.' }
  }
  try {
    return await res.json()
  } catch {
    return { ok: false, message: 'The PC sent something unreadable.' }
  }
}

const post = (path, body) =>
  api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

/* ---------------------------------------------------------------- pairing */

$('#pair-code').addEventListener('input', (e) => {
  const digits = e.target.value.replace(/\D/g, '').slice(0, 8)
  e.target.value = digits.length > 4 ? `${digits.slice(0, 4)} ${digits.slice(4)}` : digits
})

$('#pair-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const code = $('#pair-code').value.replace(/\D/g, '')
  if (code.length !== 8) return ($('#pair-error').textContent = 'The code is eight digits.')
  $('#pair-error').textContent = ''
  let body
  try {
    const res = await fetch('/api/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name: deviceName() }),
    })
    body = await res.json()
  } catch {
    body = { ok: false, message: 'The PC did not answer.' }
  }
  if (!body.ok) return ($('#pair-error').textContent = body.message ?? 'That did not work.')
  token = body.token
  try {
    localStorage.setItem(TOKEN_KEY, token)
  } catch {
    /* works for this visit only */
  }
  $('#pair-code').value = ''
  start()
})

function deviceName() {
  const m = /Android [\d.]+; ([^;)]+)/.exec(navigator.userAgent)
  return m ? m[1].trim() : /iPhone|iPad/.test(navigator.userAgent) ? 'iPhone' : 'Browser'
}

/* ------------------------------------------------------------------- tabs */

const views = { chat: $('#v-chat'), files: $('#v-files'), control: $('#v-control') }
let currentView = 'chat'

function show(view) {
  currentView = view
  for (const [name, node] of Object.entries(views)) node.hidden = name !== view
  for (const b of $('#tabs').children) b.classList.toggle('on', b.dataset.view === view)
  if (view === 'files' && !filesLoaded) openFolder('')
  if (view === 'control') loadControl()
}
$('#tabs').addEventListener('click', (e) => {
  const view = e.target.dataset?.view
  if (view) show(view)
})

/* ------------------------------------------------------------------ sheet */

function openSheet(title, body) {
  $('#sheet-title').textContent = title
  const host = $('#sheet-body')
  host.replaceChildren(body)
  host.scrollTop = 0
  $('#sheet').hidden = false
}
const closeSheet = () => ($('#sheet').hidden = true)
$('#sheet-close').addEventListener('click', closeSheet)
$('#sheet').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeSheet()
})

/* The Android back button, passed in by the app: close what is on top first. */
window.vesperBack = () => {
  if (!$('#sheet').hidden) return closeSheet(), true
  if (currentView === 'files' && folder.path) return openFolder(folder.parent ?? ''), true
  if (currentView !== 'chat') return show('chat'), true
  return false
}

/* --------------------------------------------------------------- sanitise */

/**
 * A written answer arrives as markup the model composed. Before it goes on
 * screen it is rebuilt from a short list of harmless tags, with every
 * attribute dropped except a web link's address. Nothing scripted survives.
 */
const TAGS = new Set([
  'P', 'BR', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'SMALL', 'SUB', 'SUP', 'H1', 'H2', 'H3', 'H4', 'H5', 'UL', 'OL',
  'LI', 'PRE', 'CODE', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'HR', 'DIV', 'SPAN', 'A', 'DL',
  'DT', 'DD',
])
const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'FORM', 'INPUT', 'BUTTON', 'SVG', 'VIDEO', 'AUDIO', 'IMG'])

function cleanInto(target, source) {
  for (const node of source.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      target.append(node.textContent)
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      if (DROP.has(node.tagName)) continue
      if (!TAGS.has(node.tagName)) {
        cleanInto(target, node)
        continue
      }
      const tag = /^H[12]$/.test(node.tagName) ? 'h3' : node.tagName.toLowerCase()
      const copy = document.createElement(tag)
      if (tag === 'a') {
        const href = node.getAttribute('href') ?? ''
        if (/^https?:\/\//i.test(href)) {
          copy.href = href
          copy.target = '_blank'
          copy.rel = 'noopener noreferrer'
        }
      }
      cleanInto(copy, node)
      target.append(copy)
    }
  }
}

function safeMarkup(html) {
  const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html')
  const out = el('div')
  cleanInto(out, doc.body)
  return out
}

/* ------------------------------------------------------------------ voice */

let speaking = false

function speak(text) {
  const said = String(text ?? '').trim()
  if (!said) return
  if (native?.speak) {
    native.speak(said)
  } else if ('speechSynthesis' in window) {
    const u = new SpeechSynthesisUtterance(said)
    u.lang = 'en-GB'
    speechSynthesis.cancel()
    speechSynthesis.speak(u)
  }
  speaking = true
}

function hush() {
  if (!speaking) return
  speaking = false
  if (native?.stopSpeaking) native.stopSpeaking()
  else if ('speechSynthesis' in window) speechSynthesis.cancel()
}

/** Called by the Android app with what it heard. */
window.vesperHeard = (text) => {
  $('#mic').dataset.live = '0'
  const heard = String(text ?? '').trim()
  if (heard) ask(heard, false)
}
window.vesperListenEnded = () => ($('#mic').dataset.live = '0')

$('#mic').addEventListener('click', () => {
  hush()
  if (native?.listen) {
    $('#mic').dataset.live = '1'
    return native.listen()
  }
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition
  // A browser only lends the microphone to a secure (https) page.
  if (!window.isSecureContext) {
    return toast('Talking needs the secure address: on the PC, Settings → Phone link → Secure address. You can type meanwhile.', true)
  }
  if (!Recognition) return toast('This browser cannot listen. You can type instead.', true)
  const rec = new Recognition()
  rec.lang = 'en-GB'
  rec.onresult = (e) => window.vesperHeard(e.results[0][0].transcript)
  rec.onend = window.vesperListenEnded
  rec.onerror = (e) => {
    window.vesperListenEnded()
    // Most often the microphone permission, or Siri & Dictation being off on an iPhone.
    if (e?.error === 'not-allowed' || e?.error === 'service-not-allowed') {
      toast('The phone would not lend the microphone. Allow it for this page, and on iPhone turn on Dictation (Settings → General → Keyboard).', true)
    }
  }
  $('#mic').dataset.live = '1'
  try {
    rec.start()
  } catch {
    window.vesperListenEnded()
    toast('Listening could not start. You can type instead.', true)
  }
})

/* ------------------------------------------------------------------- chat */

let socket = null
let socketReady = false
let askSeq = 0
let current = null // { id, node, text, tools, spoken }
let retry = 0

function setLink(on, label) {
  $('#link').dataset.on = on ? '1' : '0'
  $('#link span').textContent = label ?? (on ? 'Connected' : 'Offline')
}

function setBusy(busy, label) {
  $('#reactor').dataset.busy = busy ? '1' : '0'
  $('#state').dataset.busy = busy ? '1' : '0'
  $('#state').textContent = label ?? (busy ? 'Processing' : 'Online')
}

function addTurn(cls, text) {
  const node = el('div', `turn ${cls}`, text)
  const log = $('#log')
  log.append(node)
  while (log.children.length > 60) log.firstChild.remove()
  log.scrollTop = log.scrollHeight
  return node
}

function connect() {
  if (!token) return
  socketReady = false
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`)
  socket = ws

  ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token })))

  ws.addEventListener('message', (e) => {
    let msg
    try {
      msg = JSON.parse(e.data)
    } catch {
      return
    }
    if (msg.type === 'ready') {
      socketReady = true
      retry = 0
      return setLink(true)
    }
    if (msg.type === 'blade' && msg.blade) return showBlade(msg.blade)
    if (msg.type === 'remind' && typeof msg.say === 'string') {
      // A reminder or timer from the PC: shown, and said unless he is mid-answer.
      addTurn('him', msg.say)
      toast(msg.say)
      if (!current) speak(msg.say)
      return
    }
    if (!current || (msg.ask && msg.ask !== current.id)) return

    if (msg.type === 'text') {
      current.text += msg.delta ?? ''
      current.body.textContent = current.text
      $('#log').scrollTop = $('#log').scrollHeight
      setBusy(true, 'Responding')
    } else if (msg.type === 'tool' && msg.name) {
      const name = String(msg.name).replace(/^mcp__/, '').replace(/^vesper_?[a-z]*__/, '').replace(/[_-]+/g, ' ')
      current.tool.textContent = `accessing ${name}`
      setBusy(true, 'Accessing systems')
    } else if (msg.type === 'done') {
      const text = (current.text || msg.text || '').trim()
      current.body.textContent = text || 'Done.'
      current.tool.remove()
      if (current.spoken) speak(text)
      current = null
      setBusy(false)
    } else if (msg.type === 'error') {
      current.node.classList.add('fail')
      current.body.textContent = msg.message ?? 'Something went wrong on the PC.'
      current.tool.remove()
      current = null
      setBusy(false)
    }
  })

  ws.addEventListener('close', (e) => {
    if (socket !== ws) return
    socketReady = false
    setLink(false)
    if (current) {
      current.node.classList.add('fail')
      current.body.textContent = 'The connection dropped before he finished.'
      current.tool.remove()
      current = null
      setBusy(false)
    }
    if (e.code === 4401) return unpair()
    if (token) setTimeout(connect, Math.min(15000, 1000 * 2 ** retry++))
  })
}

function ask(text, typed) {
  const said = text.trim()
  if (!said) return
  hush()
  if (!socketReady) return toast('Not connected to the PC yet.', true)
  if (current) {
    // A new question replaces the one in flight, as on the PC.
    socket.send(JSON.stringify({ type: 'interrupt' }))
    current.tool.remove()
    current = null
  }
  addTurn('you', said)
  const node = addTurn('him', '')
  const tool = el('span', 'tool', 'thinking')
  const body = el('span')
  node.append(tool, body)
  const id = `p${++askSeq}`
  // A typed question may get a full written answer; a spoken one is read back.
  current = { id, node, tool, body, text: '', spoken: !typed }
  socket.send(JSON.stringify({ type: 'ask', text: said, id, typed }))
  setBusy(true)
}

$('#ask-form').addEventListener('submit', (e) => {
  e.preventDefault()
  const box = $('#ask')
  const text = box.value
  box.value = ''
  ask(text, true)
})

/** Something VESPER chose to show: a written answer, a picture, a page. */
function showBlade(blade) {
  let body
  if (blade.kind === 'markup') {
    body = safeMarkup(blade.html)
  } else if (blade.url && /^https?:\/\//i.test(blade.url) && !/^https?:\/\/(127\.|localhost)/i.test(blade.url)) {
    body = el('div', 'actions')
    body.append(el('p', 'info', blade.url))
    const open = el('button', 'btn primary', 'Open in browser')
    open.addEventListener('click', () => window.open(blade.url, '_blank', 'noopener'))
    body.append(open)
  } else {
    body = el('p', 'info', 'He put this on the PC screen. It cannot be shown on the phone.')
  }
  const title = blade.title || 'From VESPER'
  openSheet(title, body)
  // Keep a way back to it in the conversation.
  if (current) {
    const again = el('button', 'btn open-blade', `Open: ${title}`.slice(0, 40))
    again.addEventListener('click', () => openSheet(title, body))
    current.node.append(el('br'), again)
  }
}

/* ----------------------------------------------------------------- gauges */

async function pollSystem() {
  if (!token || document.hidden) return
  const s = await api('/api/system')
  const host = $('#gauges')
  if (!s || s.ok === false) return host.replaceChildren()
  const item = (label, value) => {
    const span = el('span', null, `${label} `)
    span.append(el('b', null, value == null ? '—' : `${Math.round(value)}%`))
    return span
  }
  host.replaceChildren(item('CPU', s.cpu), item('RAM', s.mem), item('Disk', s.disk))
}

/* ------------------------------------------------------------------ files */

let filesLoaded = false
let folder = { path: '', parent: null }

const size = (n) => {
  if (n == null) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

function crumbs(path) {
  const host = $('#crumbs')
  host.replaceChildren()
  const add = (label, target) => {
    const b = el('button', null, label)
    b.type = 'button'
    b.addEventListener('click', () => openFolder(target))
    host.append(b)
  }
  add('This PC', '')
  if (path) {
    const parts = path.split('\\').filter(Boolean)
    let built = ''
    for (const part of parts) {
      built = built ? `${built}\\${part}` : `${part}\\`
      add(part, built)
    }
  }
  host.scrollLeft = host.scrollWidth
}

async function openFolder(path) {
  filesLoaded = true
  const host = $('#files')
  host.replaceChildren(el('div', 'empty', 'Opening…'))
  const res = await api(`/api/fs/list?path=${encodeURIComponent(path)}`)
  if (!res.ok) {
    host.replaceChildren(el('div', 'empty', res.message ?? 'That folder could not be opened.'))
    return
  }
  folder = { path: res.path, parent: res.parent }
  crumbs(res.path)
  $('#up-btn').disabled = $('#mk-btn').disabled = !res.path
  host.replaceChildren()
  if (!res.entries.length) host.append(el('div', 'empty', 'This folder is empty.'))
  for (const entry of res.entries) {
    const row = el('button', 'row')
    row.type = 'button'
    row.append(
      el('span', entry.dir ? 'glyph' : 'glyph file', entry.dir ? '▸' : '·'),
      el('span', 'name', entry.name),
      el('span', 'meta', entry.dir ? '' : size(entry.size)),
    )
    row.addEventListener('click', () => (entry.dir ? openFolder(entry.path) : fileSheet(entry)))
    host.append(row)
  }
  host.scrollTop = 0
}

const IMAGE = /\.(png|jpe?g|gif|webp|bmp)$/i
const TEXT = /\.(txt|md|log|csv|json|js|mjs|ts|tsx|py|java|c|cpp|h|cs|html|css|xml|yml|yaml|ini|cfg|bat|cmd|ps1|sh)$/i

async function ticket(path) {
  const res = await post('/api/fs/ticket', { path })
  if (!res.ok) toast(res.message ?? 'That file could not be read.', true)
  return res.ok ? res.url : null
}

function fileSheet(entry) {
  const body = el('div', 'actions')
  const when = entry.modified ? ` · changed ${new Date(entry.modified).toLocaleDateString()}` : ''
  body.append(el('p', 'info', `${entry.path}\n${size(entry.size)}${when}`))

  const download = el('button', 'btn primary', 'Download to phone')
  download.addEventListener('click', async () => {
    const url = await ticket(entry.path)
    if (!url) return
    if (native?.download) native.download(new URL(url, location.href).href, entry.name)
    else location.href = url
    toast('Download started.')
    closeSheet()
  })
  body.append(download)

  if (IMAGE.test(entry.name) || (TEXT.test(entry.name) && (entry.size ?? 0) < 400_000)) {
    const view = el('button', 'btn', 'View')
    view.addEventListener('click', async () => {
      const url = await ticket(entry.path)
      if (!url) return
      if (IMAGE.test(entry.name)) {
        const img = el('img')
        img.alt = entry.name
        img.src = `${url}?inline=1`
        return openSheet(entry.name, img)
      }
      const text = await fetch(url).then((r) => r.text()).catch(() => null)
      openSheet(entry.name, el('div', 'plain', text ?? 'It could not be read.'))
    })
    body.append(view)
  }
  openSheet(entry.name, body)
}

$('#up-btn').addEventListener('click', () => $('#up-input').click())
$('#up-input').addEventListener('change', async (e) => {
  const files = [...e.target.files]
  e.target.value = ''
  if (!files.length || !folder.path) return
  let sent = 0
  for (const file of files) {
    toast(`Sending ${file.name}…`)
    const res = await api(`/api/fs/upload?dir=${encodeURIComponent(folder.path)}&name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    })
    if (res.ok) sent++
    else toast(res.message ?? `${file.name} could not be sent.`, true)
  }
  if (sent) toast(sent === 1 ? 'Saved to the PC.' : `${sent} files saved to the PC.`)
  openFolder(folder.path)
})

$('#mk-btn').addEventListener('click', async () => {
  const name = prompt('Name for the new folder')
  if (!name || !folder.path) return
  const res = await post('/api/fs/mkdir', { dir: folder.path, name })
  if (!res.ok) toast(res.message ?? 'That folder could not be created.', true)
  openFolder(folder.path)
})

/* ---------------------------------------------------------------- control */

async function pc(kind, value, extra, quiet) {
  const res = await post('/api/pc', { kind, value, extra })
  if (!quiet || !res.ok) toast(res.message ?? (res.ok ? 'Done.' : 'That did not work.'), !res.ok)
  return res
}

const TILES = [
  { label: 'Volume +', run: () => pc('volume', 'up', 5) },
  { label: 'Volume −', run: () => pc('volume', 'down', 5) },
  { label: 'Mute', run: () => pc('volume', 'mute') },
  { label: 'Lock', run: () => pc('power', 'lock') },
  { label: 'Sleep', confirm: true, run: () => pc('power', 'sleep') },
  { label: 'Cancel shutdown', run: () => pc('power', 'cancel') },
  { label: 'Restart', confirm: true, run: () => pc('power', 'restart') },
  { label: 'Shut down', confirm: true, run: () => pc('power', 'shutdown') },
  { label: 'Close all windows', confirm: true, run: () => pc('window', 'all', 'close').then(loadWindows) },
]

function buildTiles() {
  const host = $('#tiles')
  host.replaceChildren()
  for (const t of TILES) {
    const b = el('button', 'tile', t.label)
    b.type = 'button'
    let timer = 0
    b.addEventListener('click', () => {
      // The ones that end a session or close work take a second tap.
      if (t.confirm && b.dataset.armed !== '1') {
        b.dataset.armed = '1'
        b.textContent = 'Tap again'
        timer = setTimeout(() => {
          b.dataset.armed = '0'
          b.textContent = t.label
        }, 4000)
        return
      }
      clearTimeout(timer)
      b.dataset.armed = '0'
      b.textContent = t.label
      t.run()
    })
    host.append(b)
  }
}

async function loadWindows() {
  const host = $('#windows')
  const res = await api('/api/windows')
  host.replaceChildren()
  const list = res.windows ?? []
  if (!list.length) return host.append(el('div', 'empty', 'Nothing is open.'))
  for (const w of list) {
    const row = el('button', 'row')
    row.type = 'button'
    row.append(el('span', 'glyph', '×'), el('span', 'name', w.title), el('span', 'meta', 'close'))
    row.addEventListener('click', async () => {
      // By its program where that is unambiguous, otherwise by its title.
      await pc('window', w.proc === 'ApplicationFrameHost' ? w.title : w.proc, 'close', true)
      setTimeout(loadWindows, 900)
    })
    host.append(row)
  }
}
$('#win-refresh').addEventListener('click', loadWindows)

let apps = null
function drawApps() {
  const host = $('#apps')
  const q = $('#app-search').value.trim().toLowerCase()
  host.replaceChildren()
  const shown = (apps ?? []).filter((a) => !q || a.name.toLowerCase().includes(q))
  if (apps && !shown.length) return host.append(el('div', 'empty', 'Nothing matches.'))
  for (const a of shown.slice(0, 200)) {
    const b = el('button', 'app')
    b.type = 'button'
    const ic = el('span', 'ic', a.name.charAt(0).toUpperCase())
    b.append(ic, el('span', null, a.name))
    b.addEventListener('click', () => pc('app', a.name))
    host.append(b)
    if (a.icon) loadIcon(ic, a.icon)
  }
}

/** Icons need the token, so they are fetched rather than linked. */
const iconCache = new Map()
async function loadIcon(host, id) {
  let url = iconCache.get(id)
  if (!url) {
    try {
      const res = await fetch(`/api/appicon?id=${id}`, { headers: { authorization: `Bearer ${token}` } })
      if (!res.ok) return
      url = URL.createObjectURL(await res.blob())
      iconCache.set(id, url)
    } catch {
      return
    }
  }
  const img = el('img')
  img.alt = ''
  img.src = url
  host.replaceChildren(img)
}
$('#app-search').addEventListener('input', drawApps)

async function loadControl() {
  loadWindows()
  if (apps) return
  $('#apps').replaceChildren(el('div', 'empty', 'Reading what is installed…'))
  const res = await api('/api/apps')
  apps = res.apps ?? []
  drawApps()
}

/* ------------------------------------------------------------------ start */

async function start() {
  if (!token) {
    $('#main').hidden = true
    $('#pair').hidden = false
    return
  }
  $('#pair').hidden = true
  $('#main').hidden = false
  setLink(false, 'Connecting')
  const hello = await api('/api/hello')
  if (!token) return // unpaired by the 401 above
  if (!hello.ok) setLink(false, 'PC unreachable')
  if (!$('#log').children.length) addTurn('note', 'Type, or tap the microphone and speak.')
  buildTiles()
  connect()
  pollSystem()
}

setInterval(pollSystem, 5000)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && token && (!socket || socket.readyState > 1)) connect()
})

start()
