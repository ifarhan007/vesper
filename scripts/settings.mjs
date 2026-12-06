/**
 * The person's own settings, for the installed app.
 *
 * Kept in settings.json in their data folder (%LOCALAPPDATA%\Vesper), never in
 * the program folder: an update replaces the program and leaves these alone,
 * and nothing about one person is ever shipped to the next.
 *
 * This file turns those settings into the two things the rest of Vesper reads:
 * environment variables for the bridge (what he may do, which model, the API
 * key), and a small script for the page (their name, the voice).
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * The two plans. Free: Google Gemini, with the person's own free Gemini key.
 * Paid: Anthropic Claude, with their own Anthropic API key. Both keys can be
 * kept, so switching is a single choice in Settings.
 */
export const PLANS = ['free', 'paid']

export const GEMINI_MODELS = {
  'gemini-3.5-flash-lite': 'Gemini 3.5 Flash-Lite — quick (recommended)',
  'gemini-3.8-flash': 'Gemini 3.8 Flash — smarter, but often very slow or busy on the free tier',
}

export const MODELS = {
  'claude-sonnet-5-5': 'Claude Sonnet 5.5 — quick, and the best value',
  'claude-opus-5-5': 'Claude Opus 5.5 — the most capable, costs more per answer',
  'claude-haiku-5-5': 'Claude Haiku 5.5 — the fastest and cheapest, less capable',
}
export const VOICES = {
  george: 'George — a natural British male voice, made on this PC (needs a 330 MB download once)',
  butler: 'Standard British male — instant, more robotic',
  warm: 'Warm female — instant, and a gentler way of speaking',
}
export const ADDRESSES = ['sir', 'madam', 'name', 'none']

/** What a fresh install starts from. Every permission beyond opening apps is off. */
export const DEFAULTS = {
  name: '',
  location: '',
  address: 'name',
  voice: 'george',
  model: 'claude-sonnet-5-5',
  apiKey: '',
  plan: 'free',
  geminiKey: '',
  geminiModel: 'gemini-3.5-flash-lite',
  permissions: {
    apps: true, // open and close programs, folders, settings, volume, power
    files: false, // a command shell, and reading and writing files on every drive
    screen: false, // mouse and keyboard in any open program
    admin: false, // ask to run a command as administrator (approved on screen)
    phone: false, // the phone link through Tailscale
  },
  startWithWindows: false,
  // The phone link's secure (https) address, needed for voice on iPhones.
  phoneSecure: false,
}

export function settingsFile(home) {
  return join(home, 'settings.json')
}

export async function loadSettings(home) {
  try {
    const raw = JSON.parse(await readFile(settingsFile(home), 'utf8'))
    return clean(raw)
  } catch {
    return null
  }
}

/** Only known fields, of the right types; anything else is dropped. */
export function clean(raw) {
  const s = structuredClone(DEFAULTS)
  const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').trim().slice(0, max) : '')
  s.name = text(raw?.name, 40)
  s.location = text(raw?.location, 60)
  if (ADDRESSES.includes(raw?.address)) s.address = raw.address
  if (raw?.voice in VOICES) s.voice = raw.voice
  if (raw?.model in MODELS) s.model = raw.model
  s.apiKey = text(raw?.apiKey, 300)
  if (PLANS.includes(raw?.plan)) s.plan = raw.plan
  // Keys arrive pasted: drop stray quotes and any spaces or line breaks the copy picked up.
  const key = (v) => text(v, 400).replace(/["'`\s]/g, '')
  s.apiKey = key(raw?.apiKey)
  s.geminiKey = key(raw?.geminiKey)
  if (raw?.geminiModel in GEMINI_MODELS) s.geminiModel = raw.geminiModel
  for (const key of Object.keys(DEFAULTS.permissions)) {
    if (typeof raw?.permissions?.[key] === 'boolean') s.permissions[key] = raw.permissions[key]
  }
  // Screen control and administrator requests ride on the app controls.
  if (!s.permissions.apps) {
    s.permissions.screen = false
    s.permissions.admin = false
  }
  s.startWithWindows = raw?.startWithWindows === true
  s.phoneSecure = raw?.phoneSecure === true
  return s
}

export async function saveSettings(home, settings) {
  const file = settingsFile(home)
  await writeFile(`${file}.tmp`, JSON.stringify(settings, null, 2), 'utf8')
  await rename(`${file}.tmp`, file)
}

/** Whether setup has been completed. */
export const configured = (s) => Boolean(s && s.name && (s.plan === 'free' ? s.geminiKey : s.apiKey))

/** What they are called, given the choice they made. */
function addressOf(s) {
  if (s.address === 'name') return s.name || 'none'
  return s.address
}

/** Fixed drives on this machine, for "files on every drive". */
function drives() {
  const out = []
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    if (existsSync(`${letter}:\\`)) out.push(`${letter}:\\`)
  }
  return out.join(',')
}

/**
 * The bridge's environment. Built from scratch for the parts that matter: no
 * inherited switch can widen what was chosen here, and no Claude login that
 * happens to be on this machine is used in place of their own API key.
 */
export function bridgeEnv(base, s, dataDir) {
  const env = { ...base }
  for (const key of Object.keys(env)) {
    if (/^(VESPER_|ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE|GEMINI_|GOOGLE_API_KEY)/i.test(key)) delete env[key]
  }
  // Exactly one engine, with exactly the key chosen for it.
  if (s.plan === 'free') {
    env.VESPER_ENGINE = 'gemini'
    env.GEMINI_API_KEY = s.geminiKey
    env.VESPER_GEMINI_MODEL = s.geminiModel
  } else {
    env.VESPER_ENGINE = 'claude'
    env.ANTHROPIC_API_KEY = s.apiKey
  }
  env.VESPER_MODEL = s.model
  env.VESPER_DATA = dataDir
  env.VESPER_WORKSPACE = join(dataDir, 'workspace')
  env.VESPER_ADDRESS = addressOf(s)
  if (s.voice === 'warm') env.VESPER_PERSONA = 'warm'
  // George is made by the bridge, on the processor (bridge/voice.mjs): on some
  // graphics chips the in-page version comes out as hiss. Loading starts at
  // launch so he is ready by the time the boot sequence ends.
  if (s.voice === 'george') {
    env.VITE_TTS_ENGINE = 'kokoro'
    env.VITE_KOKORO_DEVICE = 'cpu'
  }
  const p = s.permissions
  if (p.apps) env.VESPER_PC_CONTROL = '1'
  if (p.apps && p.screen) env.VESPER_DESKTOP = '1'
  if (p.apps && p.admin) env.VESPER_ADMIN = '1'
  if (p.files) {
    env.VESPER_ALLOW_WRITES = '1'
    env.VESPER_FILE_ROOTS = drives()
  }
  if (p.phone) env.VESPER_REMOTE = '1'
  if (p.phone && s.phoneSecure) env.VESPER_REMOTE_HTTPS = '1'
  return env
}

/** The page's per-person settings, as the script /runtime-config.js. */
export function runtimeConfig(s) {
  const config = {
    VITE_VESPER_USER: s.name,
    VITE_VESPER_LOCATION: s.location,
    VITE_VESPER_ADDRESS: addressOf(s),
    VITE_TTS_ENGINE: s.voice === 'george' ? 'kokoro' : 'system',
    VITE_KOKORO_VOICE: 'bm_george',
    VITE_KOKORO_DEVICE: 'cpu',
    VITE_VESPER_VOICE: s.voice === 'warm' ? 'warm' : 'butler',
  }
  return `window.__VESPER_CONFIG = ${JSON.stringify(config)}\n`
}

/** The settings as the setup page may see them: the API key masked. */
export function forPage(s) {
  const hint = (key, front) => (key ? `${key.slice(0, front)}…${key.slice(-4)}` : '')
  return {
    ...s,
    apiKey: '',
    geminiKey: '',
    apiKeyHint: hint(s.apiKey, 10),
    geminiKeyHint: hint(s.geminiKey, 4),
    models: MODELS,
    geminiModels: GEMINI_MODELS,
    voices: VOICES,
  }
}

/**
 * Check an API key with Anthropic before saving it, so a typo is caught on the
 * setup screen rather than as a silent assistant later. This sends the key to
 * Anthropic's own API — where it is meant to go — and nowhere else.
 */
export async function checkApiKey(key) {
  if (!/^sk-ant-[\w-]{20,}$/.test(key)) {
    return { ok: false, message: 'That does not look like an Anthropic API key. They start with "sk-ant-".' }
  }
  try {
    const res = await fetch('https://api.anthropic.com/v1/models?limit=1', {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(15000),
    })
    if (res.ok) return { ok: true }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, message: 'Anthropic did not accept that key. Check it was copied in full.' }
    }
    return { ok: false, message: `Anthropic answered with an error (${res.status}). Try again in a minute.` }
  } catch {
    return { ok: false, message: 'Could not reach Anthropic to check the key. Is this PC online?' }
  }
}

/**
 * Start with Windows, or not. One entry under the user's own Run key — no
 * administrator rights, and removed again by unticking it or by uninstalling.
 */
export function setStartup(enabled, exePath) {
  return new Promise((resolve) => {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
    const args = enabled
      ? ['add', key, '/v', 'Vesper', '/t', 'REG_SZ', '/d', `"${exePath}" --background`, '/f']
      : ['delete', key, '/v', 'Vesper', '/f']
    execFile('reg.exe', args, { windowsHide: true }, (err) => resolve(!err || !enabled))
  })
}
