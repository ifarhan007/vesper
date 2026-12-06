/**
 * Vesper as an app: no terminal, one window, a tray icon.
 *
 * Vesper.exe runs this script with no console. It starts the brain (the
 * bridge) in the background, serves the finished interface itself (see
 * face.mjs), and opens it in a window of its own. It answers to the tray icon
 * over its input and output (see "tray" below): closing the window hides him,
 * and the tray's Quit stops everything.
 *
 * Two ways of being configured:
 *
 *   - Installed: the person's own settings.json in %LOCALAPPDATA%\Vesper. The
 *     first launch has none, so it opens the setup screen instead of the
 *     dashboard; the brain starts once they have saved it. See settings.mjs.
 *   - From source, for working on Vesper: a .env.local file in the project.
 *     If one is there it is used, and there is no setup screen.
 *
 * What the servers print goes to %LOCALAPPDATA%\Vesper\vesper.log.
 */

import { spawn } from 'node:child_process'
import { createReadStream, createWriteStream, existsSync, mkdirSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, extname, join, resolve, sep } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { checkGeminiKey } from '../bridge/gemini.mjs'
import { buildFace, buildIsStale, serveFace, TYPES, vendorRuntimes } from './face.mjs'
import {
  bridgeEnv,
  checkApiKey,
  clean,
  configured,
  forPage,
  loadSettings,
  runtimeConfig,
  saveSettings,
  setStartup,
} from './settings.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
process.chdir(ROOT)

// The person's own folder: settings, memory, reminders, the window's browser
// profile, the log. Never the program folder, which an update replaces.
const HOME = join(process.env.LOCALAPPDATA ?? join(ROOT, '..'), 'Vesper')
mkdirSync(HOME, { recursive: true })
const log = createWriteStream(join(HOME, 'vesper.log'), { flags: 'w' })
const note = (line) => log.write(`[app] ${new Date().toLocaleTimeString()} ${line}\n`)

const FACE_PORT = 5173
const BRIDGE_PORT = Number(process.env.VESPER_BRIDGE_PORT ?? 8787)
const FACE = `http://localhost:${FACE_PORT}`

/** From source, with a .env.local: the developer's own setup, no setup screen. */
const DEV = existsSync(join(ROOT, '.env.local'))
if (DEV && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile('.env.local')
  } catch (err) {
    note(`could not read .env.local: ${err.message}`)
  }
}

vendorRuntimes((message) => note(message))

/** Started with Windows: come up in the tray, without opening the window. */
const HIDDEN = process.argv.includes('--hidden')

let settings = DEV ? null : await loadSettings(HOME)

async function answers(url) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1500) })
    return true
  } catch {
    return false
  }
}

const bridgeUp = () => answers(`http://127.0.0.1:${BRIDGE_PORT}/health`)

/* ---------------------------------------------------------------- servers */

let bridge = null
let stopping = false
let replacing = false

function startBridge() {
  const env = DEV ? process.env : bridgeEnv(process.env, settings, HOME)
  // windowsHide: a console program; without it, a terminal window would open.
  const child = spawn(process.execPath, ['bridge/server.mjs'], { cwd: ROOT, env, windowsHide: true })
  child.stdout.on('data', (d) => log.write(d))
  child.stderr.on('data', (d) => log.write(d))
  child.once('exit', (code) => {
    if (stopping || replacing || child !== bridge) return
    note(`the brain stopped unexpectedly (${code}); shutting down`)
    shutdown(1)
  })
  bridge = child
}

/** Stop a process and everything it started (/T), without waiting. */
function kill(child) {
  try {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  } catch {
    /* already gone */
  }
}

/** New settings take effect by starting the brain again with them. */
async function restartBridge() {
  replacing = true
  if (bridge) {
    const old = bridge
    const gone = new Promise((r) => old.once('exit', r))
    kill(old)
    await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))])
  }
  replacing = false
  startBridge()
}

function shutdown(code) {
  if (stopping) return
  stopping = true
  note('stopping')
  if (bridge) kill(bridge)
  setTimeout(() => process.exit(code), 800)
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

/* ----------------------------------------------------------------- window */

/** Chrome if it is installed, Edge if not. Every Windows machine has Edge. */
function browserPath() {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
  for (const app of [['Google', 'Chrome', 'Application', 'chrome.exe'], ['Microsoft', 'Edge', 'Application', 'msedge.exe']]) {
    for (const root of roots) {
      const candidate = root && join(root, ...app)
      if (candidate && existsSync(candidate)) return candidate
    }
  }
  return null
}

/**
 * The interface, in a window of its own: no tabs, no address bar, and a
 * browser profile of its own, so the window is its own process and its exit
 * says it was closed.
 */
function openWindow(page = '/?shell=1') {
  const browser = browserPath()
  const url = `${FACE}${page}`
  if (!browser) {
    note('neither Chrome nor Edge was found; opening the default browser instead')
    spawn('cmd.exe', ['/c', 'start', '', url], { windowsHide: true, stdio: 'ignore' })
    return null
  }
  return spawn(
    browser,
    [
      `--app=${url}`,
      `--user-data-dir=${join(HOME, /chrome\.exe$/i.test(browser) ? 'chrome-profile' : 'profile')}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--start-maximized',
    ],
    { stdio: 'ignore' },
  )
}

/* ------------------------------------------------------------------- tray */

const TRAY = process.argv.includes('--tray')
const tell = (word) => {
  if (TRAY) process.stdout.write(`${word}\n`)
}

/** The main window, while it is open. */
let current = null

function showWindow(page) {
  if (current) {
    // A second page (settings, about) opens as a window of its own; the
    // browser hands it to the one already running, so it is not watched.
    if (page) openWindow(page)
    return
  }
  const window = openWindow(page)
  if (!window) return
  current = window
  window.once('exit', () => {
    if (current === window) current = null
    note('the window was closed')
    if (TRAY) tell('closed')
    else shutdown(0)
  })
  window.once('error', (err) => {
    if (current === window) current = null
    note(`the window could not open: ${err.message}`)
  })
}

/** The dashboard if set up, the setup screen if not. */
const home = () => (DEV || configured(settings) ? undefined : '/setup/')

if (TRAY) {
  let pending = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    pending += chunk
    let nl
    while ((nl = pending.indexOf('\n')) >= 0) {
      const command = pending.slice(0, nl).trim()
      pending = pending.slice(nl + 1)
      if (command === 'open') showWindow(home())
      else if (command === 'settings') showWindow(DEV ? undefined : '/setup/')
      else if (command === 'about') showWindow('/setup/about.html')
      else if (command === 'quit') shutdown(0)
    }
  })
  // The tray icon has gone — quit, logged off, or killed. Nothing outlives it.
  process.stdin.on('end', () => shutdown(0))
}

/* ------------------------------------------------------- setup and pages */

const SETUP_DIR = join(ROOT, 'setup')
const LEGAL = { '/legal/license.txt': 'LICENSE', '/legal/notices.txt': 'THIRD_PARTY_NOTICES.txt' }

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/**
 * Only this app's own page may read or change settings. Two checks, because
 * the server is on this machine and any web page in any browser can try to
 * reach it: the Host must be this server's own name (which stops a hostile
 * site that has pointed its own name at this machine), and a change must come
 * from this server's own page (which stops another site submitting one).
 */
function trusted(req, change) {
  const host = String(req.headers.host ?? '')
  if (host !== `localhost:${FACE_PORT}` && host !== `127.0.0.1:${FACE_PORT}`) return false
  if (!change) return true
  const origin = String(req.headers.origin ?? '')
  return origin === `http://localhost:${FACE_PORT}` || origin === `http://127.0.0.1:${FACE_PORT}`
}

async function readBody(req, limit = 16 * 1024) {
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

async function sendFile(res, file) {
  const info = await stat(file).catch(() => null)
  if (!info?.isFile()) {
    res.writeHead(404)
    res.end()
    return
  }
  res.writeHead(200, {
    'content-type': TYPES[extname(file).toLowerCase()] ?? 'text/plain; charset=utf-8',
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  })
  createReadStream(file).pipe(res)
}

async function routes(req, res, path) {
  if (path === '/runtime-config.js') {
    if (DEV) return false // the build's own empty default, and .env.local
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
    res.end(runtimeConfig(settings ?? clean({})))
    return true
  }

  if (path === '/setup' || path.startsWith('/setup/')) {
    const rel = path.replace(/^\/setup\/?/, '') || 'index.html'
    const file = resolve(SETUP_DIR, rel)
    if (!file.startsWith(SETUP_DIR + sep)) {
      res.writeHead(404)
      res.end()
      return true
    }
    await sendFile(res, file)
    return true
  }

  if (LEGAL[path]) {
    await sendFile(res, join(ROOT, LEGAL[path]))
    return true
  }

  if (!path.startsWith('/api/setup')) return false

  if (!trusted(req, req.method !== 'GET')) {
    json(res, 403, { ok: false, message: 'Not allowed.' })
    return true
  }

  if (req.method === 'GET' && path === '/api/setup') {
    json(res, 200, { ok: true, dev: DEV, configured: configured(settings), settings: forPage(settings ?? clean({})) })
    return true
  }

  if (req.method === 'GET' && path === '/api/setup/state') {
    json(res, 200, { ok: true, configured: configured(settings), running: await bridgeUp() })
    return true
  }

  if (req.method === 'POST' && path === '/api/setup') {
    if (DEV) {
      json(res, 400, { ok: false, message: 'This copy is set up with a .env.local file.' })
      return true
    }
    const body = await readBody(req)
    if (!body) {
      json(res, 400, { ok: false, message: 'Bad request.' })
      return true
    }
    // A blank key on the form means "keep the one I already gave".
    if (!body.apiKey && settings?.apiKey) body.apiKey = settings.apiKey
    if (!body.geminiKey && settings?.geminiKey) body.geminiKey = settings.geminiKey
    const next = clean(body)
    note(`setup: save pressed (plan ${next.plan}, name ${next.name ? 'given' : 'missing'})`)
    if (!next.name) {
      json(res, 400, { ok: false, field: 'name', message: 'Tell Vesper what to call you.' })
      return true
    }
    // The key for the plan they chose must be there, and is checked with its
    // own company when it is new. The other plan's key, if any, is kept as is.
    if (next.plan === 'free') {
      if (!next.geminiKey) {
        json(res, 400, { ok: false, field: 'geminiKey', message: 'The free plan needs a Gemini API key.' })
        return true
      }
      if (next.geminiKey !== settings?.geminiKey) {
        const check = await checkGeminiKey(next.geminiKey)
        // The reason goes in the log; the key never does.
        note(`gemini key ${check.ok ? 'accepted' : `refused: ${check.message}`} (length ${next.geminiKey.length}, starts "${next.geminiKey.slice(0, 4)}")`)
        if (!check.ok) {
          json(res, 400, { ok: false, field: 'geminiKey', message: check.message })
          return true
        }
      }
    } else {
      if (!next.apiKey) {
        json(res, 400, { ok: false, field: 'apiKey', message: 'The paid plan needs an Anthropic API key.' })
        return true
      }
      if (next.apiKey !== settings?.apiKey) {
        const check = await checkApiKey(next.apiKey)
        if (!check.ok) {
          json(res, 400, { ok: false, field: 'apiKey', message: check.message })
          return true
        }
      }
    }
    await saveSettings(HOME, next)
    settings = next
    const exe = join(ROOT, 'Vesper.exe')
    if (existsSync(exe)) await setStartup(next.startWithWindows, exe)
    note('settings saved; starting the brain with them')
    await restartBridge()
    json(res, 200, { ok: true })
    return true
  }

  json(res, 404, { ok: false, message: 'Not found.' })
  return true
}

/* ------------------------------------------------------------------- main */

if (await bridgeUp()) {
  // Already running — started from a terminal with `npm start`. Show the
  // window and leave the servers to whoever started them.
  note('Vesper is already running; opening a window onto it')
  tell('ready')
  if (TRAY) showWindow()
  else {
    openWindow()
    setTimeout(() => process.exit(0), 500)
  }
} else {
  // The interface first, because the setup screen is part of it.
  if (await buildIsStale(ROOT)) {
    note('the interface changed since it was last built; building it (a few seconds)')
    if (!(await buildFace(ROOT, log))) {
      note('the interface did not build; the messages above say why')
      shutdown(1)
    }
  }
  if (!stopping) {
    const face = await serveFace(ROOT, FACE_PORT, routes)
    if (!face.ok) {
      note(`port ${FACE_PORT} is taken by something else, so the interface cannot be served`)
      shutdown(1)
    } else {
      note('serving the interface')
      process.once('exit', face.close)
    }
  }

  if (!stopping && (DEV || configured(settings))) {
    note('starting the brain')
    startBridge()
    const deadline = Date.now() + 60_000
    while (!(await bridgeUp())) {
      if (stopping) break
      if (Date.now() > deadline) {
        note('the brain did not come up within a minute')
        shutdown(1)
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
  }

  if (stopping) {
    tell('failed')
  } else {
    note(configured(settings) || DEV ? 'ready; opening the window' : 'not set up yet; opening the setup screen')
    tell('ready')
    if (!HIDDEN || !(DEV || configured(settings))) showWindow(home())
  }
}
