/**
 * The phone gateway: how a paired phone reaches this VESPER.
 *
 * A second, separate server from the bridge, because it answers to a different
 * kind of caller. The bridge trusts a page on this machine and checks where a
 * request came from. This one trusts nobody by position — every request must
 * carry the token of a device that was paired here, in person, with a code
 * shown on this PC's own screen.
 *
 * It listens on this machine only (127.0.0.1). It is reached from outside
 * through Tailscale, which carries the phone's traffic over an encrypted
 * private link and hands it to this port; nothing here is ever opened to the
 * local network or the internet. So there are two locks: being on the owner's
 * private network, and holding a paired token.
 *
 * What a paired phone can do:
 *   - talk to VESPER (relayed to the bridge as an ordinary conversation),
 *   - browse, download and upload files on this PC,
 *   - the dashboard's PC controls (open, close, volume, power).
 *
 * What it can never do is approve an administrator command. Those are answered
 * here with a refusal before they reach the phone: that approval belongs to
 * whoever is sitting at the PC.
 *
 * Off unless VESPER_REMOTE=1.
 */

import http from 'node:http'
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { access, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { PC_CONTROL, appIcon, appMenu, listWindows, pcAction } from './pc.mjs'
import { systemSnapshot } from './system.mjs'

export const REMOTE = process.env.VESPER_REMOTE === '1'
export const REMOTE_PORT = Number(process.env.VESPER_REMOTE_PORT ?? 8790)

const HERE = dirname(fileURLToPath(import.meta.url))
const MOBILE_DIR = resolvePath(HERE, '..', 'mobile')
/** Paired devices. Ends in .local so git ignores it; holds hashes, not tokens. */
const DEVICES_FILE = resolvePath(process.env.VESPER_DATA || resolvePath(HERE, '..'), 'remote-devices.local')

const sha = (s) => createHash('sha256').update(s).digest('hex')

/* ---------------------------------------------------------------- devices */

let devices = null

async function loadDevices() {
  if (devices) return devices
  try {
    devices = JSON.parse(await readFile(DEVICES_FILE, 'utf8'))
    if (!Array.isArray(devices)) devices = []
  } catch {
    devices = []
  }
  return devices
}

const saveDevices = () => writeFile(DEVICES_FILE, JSON.stringify(devices, null, 2), 'utf8').catch(() => {})

export async function listDevices() {
  return (await loadDevices()).map((d) => ({ id: d.id, name: d.name, paired: d.paired, seen: d.seen }))
}

export async function revokeDevice(id) {
  await loadDevices()
  const before = devices.length
  devices = devices.filter((d) => d.id !== id)
  await saveDevices()
  // Anything that device has open is closed with it.
  for (const s of sockets) if (s.deviceId === id) s.close()
  return devices.length !== before
}

async function deviceFor(token) {
  if (typeof token !== 'string' || token.length < 32 || token.length > 128) return null
  const hash = Buffer.from(sha(token), 'hex')
  for (const d of await loadDevices()) {
    const known = Buffer.from(d.hash, 'hex')
    if (known.length === hash.length && timingSafeEqual(known, hash)) return d
  }
  return null
}

/* ---------------------------------------------------------------- pairing */

/**
 * One code at a time, good for ten minutes and for one phone. Five wrong
 * guesses and it is thrown away — eight digits cannot be worked through five
 * at a time before the owner notices nothing is pairing.
 */
let pairing = null
const PAIR_MS = 10 * 60_000

export function mintPairCode() {
  const code = String(randomInt(0, 100_000_000)).padStart(8, '0')
  pairing = { hash: sha(code), expires: Date.now() + PAIR_MS, misses: 0 }
  return { code, expires: pairing.expires }
}

async function redeem(code, name) {
  if (!pairing || Date.now() > pairing.expires) {
    pairing = null
    return null
  }
  const given = Buffer.from(sha(String(code ?? '').replace(/\D/g, '')), 'hex')
  const want = Buffer.from(pairing.hash, 'hex')
  if (!timingSafeEqual(given, want)) {
    if (++pairing.misses >= 5) pairing = null
    return null
  }
  pairing = null
  const token = randomBytes(32).toString('hex')
  await loadDevices()
  devices.push({
    id: randomBytes(6).toString('hex'),
    name: String(name ?? 'Phone').replace(/[^\w .,'()-]/g, '').slice(0, 40) || 'Phone',
    hash: sha(token),
    paired: Date.now(),
    seen: Date.now(),
  })
  await saveDevices()
  return token
}

/* -------------------------------------------------------------- tailscale */

const TAILSCALE = [
  join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
  'tailscale',
]

function tailscale(args, timeout = 8000) {
  return new Promise((resolve) => {
    const attempt = (i) => {
      if (i >= TAILSCALE.length) return resolve(null)
      execFile(TAILSCALE[i], args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err && err.code === 'ENOENT') return attempt(i + 1)
        resolve({ ok: !err, out: String(stdout ?? '') })
      })
    }
    attempt(0)
  })
}

/** Where a phone should point: this PC's address on the private network. */
export async function remoteAddress() {
  const res = await tailscale(['status', '--json'])
  if (!res) return { installed: false, online: false, addresses: [] }
  try {
    const s = JSON.parse(res.out)
    const online = s.BackendState === 'Running'
    const name = String(s.Self?.DNSName ?? '').replace(/\.$/, '')
    // The name, never the number. Tailscale hands a connection to this
    // gateway only when it was addressed by the PC's name; the same request
    // sent to its 100.x address is answered "not found" by Tailscale itself.
    // With the secure address on, that one first: an iPhone allows the
    // microphone only on https.
    const addresses = !online || !name ? [] : SECURE ? [`https://${name}`, name] : [name]
    return { installed: true, online, addresses, secure: SECURE, secureReady: SECURE ? secureServing : false }
  } catch {
    return { installed: true, online: false, addresses: [] }
  }
}

/**
 * Ask Tailscale to hand its port 80 to this gateway. It is the piece that lets
 * the gateway stay bound to this machine alone: Tailscale accepts the phone's
 * connection on the private network and passes it to 127.0.0.1 here. The
 * setting is remembered by Tailscale, so repeating it is harmless.
 */
export async function ensureServe() {
  const res = await tailscale(['serve', '--bg', '--http=80', `http://127.0.0.1:${REMOTE_PORT}`], 15000)
  if (SECURE) {
    // The secure address, for iPhones. Tailscale gets a certificate for this
    // PC's name, which needs HTTPS turned on for the tailnet (Tailscale admin
    // console, DNS page) and puts that name in public certificate logs — which
    // is why it is a choice in Settings rather than always on. Still reachable
    // only inside the person's own tailnet.
    const secure = await tailscale(['serve', '--bg', '--https=443', `http://127.0.0.1:${REMOTE_PORT}`], 60000)
    secureServing = Boolean(secure?.ok)
    if (!secureServing) console.log('[vesper] phone gateway: the secure address is not available — HTTPS may be off for this tailnet')
  }
  return Boolean(res?.ok)
}

/** Whether to offer the phone link on https too (VESPER_REMOTE_HTTPS=1). */
const SECURE = process.env.VESPER_REMOTE_HTTPS === '1'
let secureServing = false

/* ------------------------------------------------------------------ files */

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
}
const typeOf = (file) => TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'

/**
 * A path the phone sent, made safe to use: a real drive-letter path on this
 * machine, fully resolved so "..", mixed slashes and trailing dots are gone.
 * Network paths and anything relative are refused.
 */
export function cleanPath(raw) {
  const text = String(raw ?? '').trim()
  if (!/^[a-zA-Z]:[\\/]/.test(text) && !/^[a-zA-Z]:$/.test(text)) return null
  if (text.includes('\0')) return null
  const full = resolvePath(/^[a-zA-Z]:$/.test(text) ? `${text}\\` : text)
  return /^[a-zA-Z]:\\/.test(full) ? full : null
}

async function listDrives() {
  const out = []
  await Promise.all(
    'CDEFGHIJKLMNOPQRSTUVWXYZAB'.split('').map(async (letter) => {
      try {
        await access(`${letter}:\\`)
        out.push({ name: `${letter}:`, path: `${letter}:\\`, dir: true })
      } catch {
        /* no such drive */
      }
    }),
  )
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

async function listFolder(path) {
  const entries = await readdir(path, { withFileTypes: true })
  const rows = await Promise.all(
    entries.slice(0, 3000).map(async (e) => {
      const full = join(path, e.name)
      const row = { name: e.name, path: full, dir: e.isDirectory() }
      if (!row.dir) {
        try {
          const s = await stat(full)
          row.size = s.size
          row.modified = s.mtimeMs
        } catch {
          /* locked or vanished: list it without details */
        }
      }
      return row
    }),
  )
  return rows.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }))
}

/**
 * Download tickets. A phone's download manager cannot send the login token as
 * a header, and a token in a web address ends up in logs and history. So the
 * app asks (with its token) for a ticket to one file, and the ticket — random,
 * good for two minutes, for that file only — is what goes in the address.
 */
const tickets = new Map()
const TICKET_MS = 2 * 60_000

function issueTicket(path) {
  const now = Date.now()
  for (const [id, t] of tickets) if (t.expires < now) tickets.delete(id)
  const id = randomBytes(24).toString('hex')
  tickets.set(id, { path, expires: now + TICKET_MS })
  return id
}

/** A file name with nothing in it Windows would refuse or misread. */
const safeName = (raw) =>
  basename(String(raw ?? '').replace(/[\\/]/g, '_'))
    // Control characters are exactly what this is for: Windows rejects them in names.
    // oxlint-disable-next-line no-control-regex
    .replace(/[<>:"|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/, '')
    .slice(0, 180)

const UPLOAD_MAX = 4 * 1024 ** 3

async function freeName(dir, name) {
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let i = 0; i < 500; i++) {
    const candidate = join(dir, i === 0 ? name : `${stem} (${i})${ext}`)
    try {
      await access(candidate)
    } catch {
      return candidate
    }
  }
  return null
}

/* ----------------------------------------------------------------- server */

const sockets = new Set()

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readJson(req, limit = 16 * 1024) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (body.length > limit) return null
  }
  try {
    return JSON.parse(body || '{}')
  } catch {
    return null
  }
}

/** Pairing guesses, per caller, so a script cannot hammer the endpoint. */
const attempts = new Map()
function throttled(key) {
  const now = Date.now()
  const recent = (attempts.get(key) ?? []).filter((t) => now - t < 60_000)
  recent.push(now)
  attempts.set(key, recent)
  return recent.length > 10
}

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const file = resolvePath(MOBILE_DIR, rel)
  // Stays inside the app's own folder, whatever the address said.
  if (file !== MOBILE_DIR && !file.startsWith(MOBILE_DIR + '\\') && !file.startsWith(MOBILE_DIR + '/')) {
    res.writeHead(404)
    return res.end()
  }
  try {
    const data = await readFile(file)
    res.writeHead(200, {
      'content-type': typeOf(file),
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    })
    res.end(data)
  } catch {
    res.writeHead(404)
    res.end()
  }
}

async function handle(req, res, bridgePort) {
  const url = new URL(req.url ?? '/', 'http://vesper.local')
  const path = url.pathname

  /* -- no token needed: the app itself, pairing, a ticketed download ------- */

  if (req.method === 'GET' && path === '/Vesper.apk') {
    // The app itself, so a phone on the private network can fetch it with its
    // browser. Nothing secret in it: it holds no address and no token.
    try {
      const apk = await readFile(resolvePath(HERE, '..', 'Vesper.apk'))
      res.writeHead(200, {
        'content-type': 'application/vnd.android.package-archive',
        'content-disposition': 'attachment; filename="Vesper.apk"',
        'content-length': apk.length,
      })
      return res.end(apk)
    } catch {
      res.writeHead(404)
      return res.end('The app has not been built yet.')
    }
  }

  if (req.method === 'GET' && !path.startsWith('/api/') && !path.startsWith('/dl/')) {
    return serveStatic(req, res, path)
  }

  if (req.method === 'POST' && path === '/api/pair') {
    const who = String(req.headers['tailscale-user-login'] ?? req.socket.remoteAddress ?? '')
    if (throttled(who)) return json(res, 429, { ok: false, message: 'Too many attempts. Wait a minute.' })
    const body = await readJson(req)
    const token = body ? await redeem(body.code, body.name) : null
    if (!token) return json(res, 403, { ok: false, message: 'That code is wrong or has expired.' })
    console.log('[vesper] remote: a new device was paired')
    return json(res, 200, { ok: true, token })
  }

  if (req.method === 'GET' && path.startsWith('/dl/')) {
    const ticket = tickets.get(path.slice(4))
    if (!ticket || ticket.expires < Date.now()) {
      res.writeHead(404)
      return res.end('This download link has expired.')
    }
    let info
    try {
      info = await stat(ticket.path)
    } catch {
      res.writeHead(404)
      return res.end()
    }
    if (!info.isFile()) {
      res.writeHead(404)
      return res.end()
    }
    const inline = url.searchParams.get('inline') === '1'
    const name = basename(ticket.path)
    res.writeHead(200, {
      'content-type': inline ? typeOf(name) : 'application/octet-stream',
      'content-length': info.size,
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      // A previewed file is shown as itself and nothing more: no scripts,
      // whatever it claims to be.
      'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    })
    return createReadStream(ticket.path).on('error', () => res.destroy()).pipe(res)
  }

  /* -- everything else needs a paired device ------------------------------ */

  const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1]
  const device = await deviceFor(bearer)
  if (!device) return json(res, 401, { ok: false, message: 'This device is not paired.' })
  device.seen = Date.now()

  if (req.method === 'GET' && path === '/api/hello') {
    return json(res, 200, { ok: true, device: device.name, pc: PC_CONTROL })
  }

  if (req.method === 'GET' && path === '/api/system') {
    return json(res, 200, { ...(await systemSnapshot()), pc: PC_CONTROL })
  }

  if (req.method === 'GET' && path === '/api/fs/list') {
    const raw = url.searchParams.get('path') ?? ''
    if (!raw) return json(res, 200, { ok: true, path: '', parent: null, entries: await listDrives() })
    const dir = cleanPath(raw)
    if (!dir) return json(res, 400, { ok: false, message: 'That is not a folder on this PC.' })
    try {
      const up = dirname(dir)
      return json(res, 200, { ok: true, path: dir, parent: up === dir ? '' : up, entries: await listFolder(dir) })
    } catch (err) {
      const denied = err?.code === 'EPERM' || err?.code === 'EACCES'
      return json(res, denied ? 403 : 404, {
        ok: false,
        message: denied ? 'Windows will not let this account open that folder.' : 'That folder could not be opened.',
      })
    }
  }

  if (req.method === 'POST' && path === '/api/fs/ticket') {
    const body = await readJson(req)
    const file = cleanPath(body?.path)
    if (!file) return json(res, 400, { ok: false, message: 'That is not a file on this PC.' })
    try {
      if (!(await stat(file)).isFile()) throw new Error('not a file')
    } catch {
      return json(res, 404, { ok: false, message: 'That file could not be found.' })
    }
    return json(res, 200, { ok: true, url: `/dl/${issueTicket(file)}` })
  }

  if (req.method === 'POST' && path === '/api/fs/upload') {
    const dir = cleanPath(url.searchParams.get('dir'))
    const name = safeName(url.searchParams.get('name'))
    if (!dir || !name) return json(res, 400, { ok: false, message: 'A folder and a file name are needed.' })
    if (Number(req.headers['content-length'] ?? 0) > UPLOAD_MAX) {
      return json(res, 413, { ok: false, message: 'That file is too large to send this way.' })
    }
    let target
    try {
      if (!(await stat(dir)).isDirectory()) throw new Error('not a folder')
      target = await freeName(dir, name)
    } catch {
      return json(res, 404, { ok: false, message: 'That folder could not be found.' })
    }
    if (!target) return json(res, 409, { ok: false, message: 'Too many files already have that name.' })
    // 'wx': create, never overwrite. A file from a phone must not be able to
    // replace something that is already there.
    const out = createWriteStream(target, { flags: 'wx' })
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > UPLOAD_MAX) req.destroy()
    })
    return req
      .pipe(out)
      .on('finish', () => json(res, 200, { ok: true, saved: target, size }))
      .on('error', () => json(res, 500, { ok: false, message: 'The file could not be saved.' }))
  }

  if (req.method === 'POST' && path === '/api/fs/mkdir') {
    const body = await readJson(req)
    const dir = cleanPath(body?.dir)
    const name = safeName(body?.name)
    if (!dir || !name) return json(res, 400, { ok: false, message: 'A folder and a name are needed.' })
    try {
      await mkdir(join(dir, name))
      return json(res, 200, { ok: true })
    } catch {
      return json(res, 409, { ok: false, message: 'That folder could not be created.' })
    }
  }

  if (req.method === 'POST' && path === '/api/pc') {
    const body = await readJson(req)
    if (!body) return json(res, 400, { ok: false, message: 'Bad request.' })
    const result = await pcAction(String(body.kind ?? ''), body.value, body.extra)
    return json(res, result.ok ? 200 : 400, result)
  }

  if (req.method === 'GET' && path === '/api/apps') {
    return json(res, 200, { ok: PC_CONTROL, apps: await appMenu() })
  }

  if (req.method === 'GET' && path === '/api/appicon') {
    const png = await appIcon(url.searchParams.get('id'))
    if (!png) {
      res.writeHead(404)
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=86400' })
    return res.end(png)
  }

  if (req.method === 'GET' && path === '/api/windows') {
    const open = PC_CONTROL ? (await listWindows()).filter((w) => !w.self) : []
    return json(res, 200, { ok: true, windows: open.map((w) => ({ title: w.title, proc: w.proc })) })
  }

  void bridgePort
  return json(res, 404, { ok: false, message: 'Not found.' })
}

/**
 * The conversation. The phone's socket is joined to a fresh one on the bridge,
 * so to VESPER a phone is simply another screen — with three differences,
 * all enforced here rather than trusted to the app:
 *
 *   - nothing passes until the first frame proves a paired device;
 *   - a request for administrator approval is refused on the spot, and never
 *     shown to the phone;
 *   - the phone cannot answer questions the bridge asks of a screen (the
 *     camera, approvals) — only ask, and interrupt.
 */
function relay(socket, bridgePort) {
  let upstream = null
  let authed = false
  const queue = []

  const authTimer = setTimeout(() => {
    if (!authed) socket.close(4401, 'not paired')
  }, 8000)

  socket.on('message', async (raw) => {
    let msg
    try {
      msg = JSON.parse(String(raw))
    } catch {
      return
    }

    if (!authed) {
      const device = msg.type === 'auth' ? await deviceFor(msg.token) : null
      if (!device) return socket.close(4401, 'not paired')
      authed = true
      clearTimeout(authTimer)
      socket.deviceId = device.id
      device.seen = Date.now()
      void saveDevices()

      upstream = new WebSocket(`ws://127.0.0.1:${bridgePort}`, {
        // The bridge only talks to its own page; this gateway is part of the
        // same program, so it introduces itself as that page.
        headers: { origin: 'http://localhost:5173' },
      })
      upstream.on('open', () => {
        for (const m of queue.splice(0)) upstream.send(m)
      })
      upstream.on('message', (data) => {
        let frame
        try {
          frame = JSON.parse(String(data))
        } catch {
          return
        }
        if (frame.type === 'confirm' && frame.id) {
          // Administrator approval is for the person at the PC. Refused here.
          return upstream.send(JSON.stringify({ type: 'reply', id: frame.id, approved: false }))
        }
        if (frame.type === 'capture' && frame.id) {
          return upstream.send(
            JSON.stringify({ type: 'reply', id: frame.id, error: 'The camera is not available from the phone.' }),
          )
        }
        // The dashboard's own furniture: retints, orbits, the app menu.
        if (frame.type === 'ui' || frame.type === 'apps' || frame.type === 'panel') return
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame))
      })
      upstream.on('close', () => socket.close())
      upstream.on('error', () => socket.close())
      return
    }

    // Only these two ever go up. A phone cannot send `reply`.
    let out = null
    if (msg.type === 'ask' && typeof msg.text === 'string' && msg.text.length <= 4000) {
      out = JSON.stringify({ type: 'ask', text: msg.text, id: String(msg.id ?? ''), typed: msg.typed === true })
    } else if (msg.type === 'interrupt') {
      out = JSON.stringify({ type: 'interrupt' })
    }
    if (!out) return
    if (upstream?.readyState === WebSocket.OPEN) upstream.send(out)
    else queue.push(out)
  })

  socket.on('close', () => {
    clearTimeout(authTimer)
    sockets.delete(socket)
    upstream?.close()
  })
  socket.on('error', () => socket.close())
  sockets.add(socket)
}

export function startRemote({ bridgePort }) {
  const server = http.createServer((req, res) => {
    handle(req, res, bridgePort).catch((err) => {
      console.warn('[vesper] remote: request failed:', err?.message ?? err)
      if (!res.headersSent) json(res, 500, { ok: false, message: 'Something went wrong on the PC.' })
      else res.destroy()
    })
  })
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 })
  wss.on('connection', (socket) => relay(socket, bridgePort))

  server.on('error', (err) => console.warn('[vesper] remote: could not start:', err?.message ?? err))
  // This machine only. Tailscale is what brings a phone to this door.
  server.listen(REMOTE_PORT, '127.0.0.1', () => {
    console.log(`[vesper] phone gateway ON — 127.0.0.1:${REMOTE_PORT}, reached through Tailscale, paired devices only`)
    void ensureServe().then((ok) => {
      if (!ok) console.log('[vesper] phone gateway: Tailscale is not signed in yet, so no phone can reach it')
    })
  })
  return server
}
