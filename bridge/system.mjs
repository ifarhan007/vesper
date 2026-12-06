/**
 * Machine telemetry for the dashboard: CPU, memory, disk, network throughput
 * and the heaviest running applications.
 *
 * The browser cannot see any of this — a page has no view of the machine it is
 * running on — so the bridge, which is an ordinary Node process, measures it
 * and the page polls `GET /system`. It is strictly read-only: numbers and
 * application names, nothing that identifies a user, and nothing is ever
 * written or sent anywhere but back to the local page that asked.
 *
 * Everything here is best-effort. A reading that cannot be taken on this
 * platform comes back as null and the dashboard shows a dash, rather than the
 * endpoint failing — a gauge with no number is honest, a made-up one is not.
 */

import os from 'node:os'
import { execFile, spawn } from 'node:child_process'
import { readFile, statfs } from 'node:fs/promises'

const WIN = process.platform === 'win32'

const clampPct = (n) => Math.max(0, Math.min(100, n))
const round1 = (n) => (n == null ? null : Math.round(n * 10) / 10)

/** Run a command and hand back its stdout — or an empty string, never a throw. */
function run(command, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => resolve(err ? '' : String(stdout)),
    )
  })
}

/* --------------------------------------------------------------------- cpu */

function cpuTimes() {
  let idle = 0
  let total = 0
  for (const core of os.cpus()) {
    for (const key of Object.keys(core.times)) total += core.times[key]
    idle += core.times.idle
  }
  return { idle, total }
}

let lastCpu = cpuTimes()
let cpuPct = null

/** Busy share of all cores since the previous call. */
function sampleCpu() {
  const now = cpuTimes()
  const dt = now.total - lastCpu.total
  // Two polls landing in the same instant would divide by next to nothing and
  // report garbage; keep the last good figure until real time has passed.
  if (dt > 100) {
    cpuPct = clampPct(100 * (1 - (now.idle - lastCpu.idle) / dt))
    lastCpu = now
  }
  return cpuPct
}

/* -------------------------------------------------------------------- disk */

let disk = { at: 0, pct: null }

async function sampleDisk() {
  // The system drive fills slowly; once every half minute is plenty.
  if (Date.now() - disk.at < 30_000) return disk.pct
  const root = WIN ? `${process.env.SystemDrive || 'C:'}\\` : '/'
  try {
    const s = await statfs(root)
    disk = { at: Date.now(), pct: s.blocks ? clampPct(100 * (1 - s.bfree / s.blocks)) : null }
  } catch {
    disk = { at: Date.now(), pct: null }
  }
  return disk.pct
}

/* ----------------------------------------------------------------- network */

/**
 * Windows byte counters, summed over the physical adapters that are up.
 *
 * This used to read `netstat -e`, whose totals count the same traffic once per
 * layer of the network stack: measured on this machine, a 50 MB download moved
 * them by about 200 MB, so the dashboard showed four times the real rate. The
 * adapters themselves count each byte once, in 64-bit counters.
 *
 * Read by one PowerShell that stays running and prints a line every 1.5 s,
 * because starting PowerShell for every 2-second poll costs more than the
 * reading is worth.
 */
let winNet = null
let winWatcher = null

/**
 * Temperatures, from LibreHardwareMonitor when it is running.
 *
 * Windows' own thermal zone needs administrator rights, and on this machine's
 * AMD board it is a fixed placeholder anyway (16.9 °C, colder than the room).
 * LibreHardwareMonitor reads the real sensors with its driver, runs with
 * administrator rights itself (a sign-in task), and serves what it reads at
 * http://127.0.0.1:8085/data.json, which anyone on this PC may read. Windows
 * Firewall keeps that port closed to the network. null means no reading: the
 * monitor is not running, or has no such sensor.
 */
let winTemp = null
let tempAt = 0
const TEMP_URL = process.env.VESPER_TEMP_URL || 'http://127.0.0.1:8085/data.json'

/** Every temperature in the monitor's tree, with the hardware it belongs to. */
function temperatureSensors(node, hardware = '', out = []) {
  const value = Number.parseFloat(String(node?.Value ?? ''))
  if (/°C/.test(String(node?.Value ?? '')) && Number.isFinite(value)) out.push({ hardware, name: String(node.Text ?? ''), value })
  // Hardware nodes have an ImageURL naming their kind (cpu.png, ati.png,
  // mainboard.png...); sensors inherit the nearest one.
  const own = /images_icon\/(cpu|ati|nvidia|intel|gpu|mainboard|hdd|nic|ram)/i.exec(String(node?.ImageURL ?? ''))?.[1]
  for (const child of node?.Children ?? []) temperatureSensors(child, own ? `${own}:${node.Text}` : hardware, out)
  return out
}

async function refreshTemp() {
  if (Date.now() - tempAt < 5000) return
  tempAt = Date.now()
  try {
    const res = await fetch(TEMP_URL, { signal: AbortSignal.timeout(2000) })
    const all = temperatureSensors(await res.json())
    const cpuSensors = all.filter((s) => /^cpu:/i.test(s.hardware))
    const cpu =
      cpuSensors.find((s) => /tctl|tdie|package/i.test(s.name)) ?? cpuSensors.find((s) => /core/i.test(s.name)) ?? all.find((s) => /^cpu$/i.test(s.name))
    // A graphics card's core, or a built-in GPU's "GFX" reading on the processor.
    const gpu = all.find((s) => /^(ati|nvidia|gpu):/i.test(s.hardware) && /core|gpu/i.test(s.name)) ?? cpuSensors.find((s) => /gfx/i.test(s.name))
    winTemp = { cpu: cpu ? Math.round(cpu.value * 10) / 10 : null, gpu: gpu ? Math.round(gpu.value * 10) / 10 : null }
  } catch {
    winTemp = null
  }
}

const WIN_NET_SCRIPT =
  "$ErrorActionPreference = 'SilentlyContinue'; while ($true) { " +
  "$s = Get-NetAdapter -Physical | Where-Object Status -eq 'Up' | Get-NetAdapterStatistics; " +
  '$r = ($s | Measure-Object ReceivedBytes -Sum).Sum; $t = ($s | Measure-Object SentBytes -Sum).Sum; ' +
  '[Console]::Out.WriteLine("$r $t"); [Console]::Out.Flush(); Start-Sleep -Milliseconds 1500 }'

function watchWindowsNet() {
  if (winWatcher) return
  winWatcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_NET_SCRIPT], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  let pending = ''
  winWatcher.stdout.on('data', (chunk) => {
    pending += chunk
    let nl
    while ((nl = pending.indexOf('\n')) >= 0) {
      const [rx, tx] = pending.slice(0, nl).trim().split(/\s+/).map(Number)
      pending = pending.slice(nl + 1)
      if (Number.isFinite(rx) && Number.isFinite(tx)) winNet = { rx, tx, wide: true, at: Date.now() }
    }
  })
  winWatcher.on('exit', () => {
    winWatcher = null
  })
  winWatcher.on('error', () => {
    winWatcher = null
  })
  // Never the thing keeping the bridge alive, and gone when it goes.
  winWatcher.unref()
  winWatcher.stdout.unref?.()
}
process.on('exit', () => winWatcher?.kill())

/** The latest temperatures, or null: see winTemp. Starts the reader if needed. */
export async function temperatures() {
  tempAt = 0
  await refreshTemp()
  return winTemp
}

/** Total bytes received / sent since boot, across real interfaces. */
async function netTotals() {
  if (WIN) {
    watchWindowsNet()
    return winNet
  }
  if (process.platform === 'linux') {
    try {
      const text = await readFile('/proc/net/dev', 'utf8')
      let rx = 0
      let tx = 0
      for (const line of text.split('\n').slice(2)) {
        const [name, rest] = line.split(':')
        if (!rest || name.trim() === 'lo') continue
        const cols = rest.trim().split(/\s+/).map(Number)
        rx += cols[0] || 0
        tx += cols[8] || 0
      }
      return { rx, tx }
    } catch {
      return null
    }
  }
  return null
}

/** Old 32-bit counters wrap every 4 GB; the adapter counters read on Windows now are 64-bit. */
const WRAP = 2 ** 32
const unwrap = (delta, wide) => (delta < 0 && WIN && !wide ? delta + WRAP : delta)

let lastNet = null
let netRate = null
let netBusy = false

async function refreshNet() {
  const totals = await netTotals()
  // Timed by when the counters were read, not when we asked: the Windows
  // reader reports on its own clock, and mixing the two made the rate jump.
  const at = totals?.at ?? Date.now()
  if (!totals) {
    netRate = null
    return
  }
  if (lastNet && at === lastNet.at) return // no new reading since last time; keep the rate
  if (lastNet) {
    const secs = (at - lastNet.at) / 1000
    const down = unwrap(totals.rx - lastNet.rx, totals.wide) / secs
    const up = unwrap(totals.tx - lastNet.tx, totals.wide) / secs
    // A counter reset (adapter restarted) shows up as an absurd figure once.
    if (secs > 0 && down >= 0 && up >= 0 && down < 1.25e9 && up < 1.25e9) {
      netRate = { down: Math.round(down), up: Math.round(up) }
    }
  }
  lastNet = { ...totals, at }
}

/**
 * The latest throughput, without waiting for a new one.
 *
 * Reading the counters means running a command, and a command can be slow on a
 * busy machine. The dashboard polls on a short timeout and treats a missed
 * answer as "the bridge is down" — so the slow readings refresh in the
 * background and every request is answered from what is already known.
 */
function sampleNet() {
  if (!netBusy && (!lastNet || Date.now() - lastNet.at >= 900)) {
    netBusy = true
    refreshNet()
      .catch(() => {})
      .finally(() => {
        netBusy = false
      })
  }
  return netRate
}

/* --------------------------------------------------------------- processes */

/** Plumbing that is always running and that nobody thinks of as "an app". */
const NOISE = new Set(
  [
    'system', 'system idle process', 'registry', 'memory compression', 'smss',
    'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'svchost', 'conhost',
    'dllhost', 'sihost', 'ctfmon', 'taskhostw', 'fontdrvhost', 'dwm',
    'runtimebroker', 'searchhost', 'searchapp', 'searchindexer',
    'startmenuexperiencehost', 'shellexperiencehost', 'textinputhost',
    'backgroundtaskhost', 'applicationframehost', 'securityhealthsystray',
    'securityhealthservice', 'msmpeng', 'nissrv', 'audiodg', 'spoolsv',
    'wmiprvse', 'lockapp', 'useroobebroker', 'systemsettingsbroker',
    'smartscreen', 'comppkgsrv', 'crashpad_handler', 'werfault', 'unsecapp',
    'phoneexperiencehost', 'widgets', 'widgetservice', 'tasklist', 'netstat',
    'cmd', 'ps', 'launchd', 'kernel_task', 'systemd', 'kthreadd',
  ],
)

const FRIENDLY = {
  code: 'Visual Studio Code',
  chrome: 'Google Chrome',
  msedge: 'Microsoft Edge',
  msedgewebview2: 'Edge WebView',
  firefox: 'Firefox',
  brave: 'Brave',
  opera: 'Opera',
  explorer: 'File Explorer',
  systemsettings: 'Settings',
  node: 'Node.js',
  claude: 'Claude',
  discord: 'Discord',
  spotify: 'Spotify',
  slack: 'Slack',
  'ms-teams': 'Microsoft Teams',
  teams: 'Microsoft Teams',
  zoom: 'Zoom',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  winword: 'Word',
  excel: 'Excel',
  powerpnt: 'PowerPoint',
  outlook: 'Outlook',
  onenote: 'OneNote',
  notepad: 'Notepad',
  windowsterminal: 'Terminal',
  powershell: 'PowerShell',
  pwsh: 'PowerShell',
  python: 'Python',
  java: 'Java',
  devenv: 'Visual Studio',
  idea64: 'IntelliJ IDEA',
  steam: 'Steam',
  obs64: 'OBS Studio',
  vlc: 'VLC',
}

function tidyName(image) {
  const base = image.replace(/\.exe$/i, '')
  return FRIENDLY[base.toLowerCase()] ?? base
}

/** One row of `tasklist /fo csv`: every field is quoted, commas inside. */
function csvRow(line) {
  const out = []
  const re = /"((?:[^"]|"")*)"/g
  let m
  while ((m = re.exec(line))) out.push(m[1])
  return out
}

async function listProcesses() {
  /** image name -> resident kilobytes, summed across its processes. */
  const usage = new Map()
  const add = (image, kb) => {
    if (!image || !Number.isFinite(kb) || kb <= 0) return
    const key = image.replace(/\.exe$/i, '')
    if (NOISE.has(key.toLowerCase())) return
    usage.set(key, (usage.get(key) ?? 0) + kb)
  }

  if (WIN) {
    const out = await run('tasklist', ['/fo', 'csv', '/nh'], 8000)
    for (const line of out.split(/\r?\n/)) {
      const cols = csvRow(line)
      if (cols.length < 5) continue
      // Session "Services" is background machinery, not something on screen.
      if (cols[2].toLowerCase() === 'services') continue
      // "123,456 K" — the separator follows the system locale, so drop
      // everything that is not a digit.
      add(cols[0], Number(cols[4].replace(/\D/g, '')))
    }
  } else {
    const out = await run('ps', ['-axo', 'rss=,comm='])
    for (const line of out.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/)
      if (m) add(m[2].split('/').pop(), Number(m[1]))
    }
  }

  return [...usage.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([image, kb]) => ({ name: tidyName(image), mb: Math.round(kb / 1024) }))
}

/**
 * Every process, for the dashboard's "View all": grouped by program, with how
 * many processes each runs and the memory they use together. Windows' own
 * background parts are included but marked, so the list can hide them.
 */
export async function allProcesses() {
  const groups = new Map()
  const add = (image, kb, background) => {
    if (!image || !Number.isFinite(kb)) return
    const key = image.replace(/\.exe$/i, '')
    const g = groups.get(key.toLowerCase()) ?? { image: key, name: tidyName(image), kb: 0, count: 0, background: true }
    g.kb += Math.max(0, kb)
    g.count++
    g.background = g.background && (background || NOISE.has(key.toLowerCase()))
    groups.set(key.toLowerCase(), g)
  }
  if (WIN) {
    const out = await run('tasklist', ['/fo', 'csv', '/nh'], 8000)
    for (const line of out.split(/\r?\n/)) {
      const cols = csvRow(line)
      if (cols.length < 5) continue
      add(cols[0], Number(cols[4].replace(/\D/g, '')), cols[2].toLowerCase() === 'services')
    }
  } else {
    const out = await run('ps', ['-axo', 'rss=,comm='])
    for (const line of out.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/)
      if (m) add(m[2].split('/').pop(), Number(m[1]), false)
    }
  }
  return [...groups.values()]
    .map((g) => ({ name: g.name, image: g.image, count: g.count, mb: Math.round(g.kb / 1024), background: g.background }))
    .sort((a, b) => b.mb - a.mb)
}

let procs = { at: 0, list: [] }
let procsBusy = false

function sampleProcs() {
  // Listing every process is the one costly reading here, so it is refreshed
  // at most every five seconds, never twice at once, and — like the network
  // counters — in the background rather than while a request waits.
  if (!procsBusy && Date.now() - procs.at >= 5000) {
    procsBusy = true
    listProcesses()
      .then((list) => {
        procs = { at: Date.now(), list }
      })
      .catch(() => {
        procs = { at: Date.now(), list: procs.list }
      })
      .finally(() => {
        procsBusy = false
      })
  }
  return procs.list
}

/* ---------------------------------------------------------------- snapshot */

/**
 * Everything the dashboard shows, in one object. Never throws, and never
 * waits on anything slow: the first answer after start-up may have no network
 * figure or process list yet, and the next poll fills them in.
 */
export async function systemSnapshot() {
  try {
    const diskPct = await sampleDisk()
    const total = os.totalmem()
    return {
      ok: true,
      cpu: round1(sampleCpu()),
      mem: round1(total ? clampPct(100 * (1 - os.freemem() / total)) : null),
      disk: round1(diskPct),
      net: sampleNet(),
      procs: sampleProcs(),
      /** Installed and free memory in megabytes, for shares and "free". */
      memTotal: Math.round(total / 1048576),
      memFree: Math.round(os.freemem() / 1048576),
      /** Seconds since the machine started. */
      uptime: Math.round(os.uptime()),
      /** °C from LibreHardwareMonitor, or null when it is not running. */
      temp: (void refreshTemp(), winTemp),
    }
  } catch {
    return { ok: true, cpu: null, mem: null, disk: null, net: null, procs: [] }
  }
}
