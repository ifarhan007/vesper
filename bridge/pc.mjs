/**
 * Operating the computer VESPER runs on.
 *
 * This is what lets the dashboard behave like a shell for the machine: open an
 * application, a folder, a website or a settings page; change the volume; lock
 * the screen; sleep, restart or shut down.
 *
 * It is deliberately NOT a command line. Every action here is a named verb
 * with a narrow argument, and nothing a caller supplies is ever handed to a
 * shell to interpret:
 *
 *   - applications are started by matching a name against a built-in table and
 *     the shortcuts already in the Start menu — an installed program can be
 *     opened, an arbitrary path or command cannot;
 *   - folders come from a fixed list of the user's own (Documents, Downloads…);
 *   - websites must be plain http(s) URLs;
 *   - shutdown and restart always carry a thirty second delay, during which
 *     Windows shows its own warning and `cancel` calls it off.
 *
 * It is off unless VESPER_PC_CONTROL=1. A fresh clone stays read-only, as the
 * README promises; turning this on is a decision about your own machine.
 *
 * Windows only. Elsewhere every action reports that it is unavailable.
 */

import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { MEDIA_ACTIONS, media } from './media.mjs'
import { diagnose, reportText } from './diagnose.mjs'

const WIN = process.platform === 'win32'

export const PC_CONTROL = process.env.VESPER_PC_CONTROL === '1'

/**
 * Whether VESPER may ask to run something as administrator (VESPER_ADMIN=1).
 * "Ask" is the word: every such command is shown on the dashboard for the
 * owner to approve, and then Windows shows its own prompt on top. See
 * runElevated.
 */
export const ADMIN = PC_CONTROL && process.env.VESPER_ADMIN === '1'

/**
 * Run a PowerShell script we wrote ourselves and hand back its stdout.
 *
 * Passed as -EncodedCommand, so the text never goes through the command line's
 * quoting rules — a script with quotes and here-strings arrives exactly as
 * written. Nothing a caller supplies is ever placed in these scripts except
 * numbers and paths that have been checked first.
 */
function powershell(script, timeout = 15000) {
  return new Promise((resolve) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => resolve({ ok: !err, code: err?.code ?? 0, out: String(stdout ?? '') }),
    )
  })
}

/** A path inside single quotes in PowerShell: the only escape is the quote. */
const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`

/** Seconds of warning before a shutdown or restart takes effect. */
const POWER_DELAY = 30

const ok = (message) => ({ ok: true, message })
const fail = (message) => ({ ok: false, message })

/** Start something and let it go — never waits, never inherits our output. */
function launch(file, args = []) {
  return new Promise((resolve) => {
    try {
      const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: false })
      child.once('error', (err) => {
        // Task Manager, Registry Editor and their kind are marked "run with
        // the highest rights available", and Windows refuses to start those
        // directly from an ordinary program. Started the way the Start menu
        // starts them — through the shell — they open normally. Only tried
        // for a program that exists; a missing one must fail quietly, not
        // put up Windows' own "cannot find" box.
        if (WIN && err?.code === 'EACCES' && args.length === 0 && /^[\w.-]+\.exe$/i.test(file)) {
          const viaShell = spawn('cmd.exe', ['/c', 'start', '', file], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          })
          viaShell.once('error', () => resolve(false))
          viaShell.once('spawn', () => {
            viaShell.unref()
            resolve(true)
          })
          return
        }
        resolve(false)
      })
      child.once('spawn', () => {
        child.unref()
        resolve(true)
      })
    } catch {
      resolve(false)
    }
  })
}

/** Hand a file, folder or URI to Windows to open with whatever owns it. */
const shellOpen = (target) => launch('explorer.exe', [target])

function run(file, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true }, (err) => resolve(!err))
  })
}

/* ------------------------------------------------------------ applications */

/**
 * Things every Windows machine has, by the names people call them. The value
 * is either a program on the PATH or a URI Windows knows how to open.
 */
const BUILT_IN = {
  notepad: 'notepad.exe',
  calculator: 'calc.exe',
  calc: 'calc.exe',
  paint: 'mspaint.exe',
  'file explorer': 'explorer.exe',
  explorer: 'explorer.exe',
  files: 'explorer.exe',
  'task manager': 'taskmgr.exe',
  'command prompt': 'cmd.exe',
  cmd: 'cmd.exe',
  powershell: 'powershell.exe',
  terminal: 'wt.exe',
  'windows terminal': 'wt.exe',
  'snipping tool': 'snippingtool.exe',
  'control panel': 'control.exe',
  settings: 'ms-settings:',
  'microsoft store': 'ms-windows-store:',
  store: 'ms-windows-store:',
  camera: 'microsoft.windows.camera:',
  photos: 'ms-photos:',
  clock: 'ms-clock:',
  calendar: 'outlookcal:',
  mail: 'outlookmail:',
  maps: 'bingmaps:',
  edge: 'microsoft-edge:',
  'microsoft edge': 'microsoft-edge:',
}

let shortcuts = { at: 0, list: [] }

async function walk(dir, depth, out) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      if (depth > 0) await walk(full, depth - 1, out)
    } else if (/\.lnk$/i.test(e.name) && !NOT_AN_APP.test(e.name)) {
      out.push({ name: e.name.replace(/\.lnk$/i, ''), path: full })
    }
  }
}

/** Shortcuts installers leave beside the program: manuals, links, removers. */
const NOT_AN_APP =
  /uninstall|readme|\bhelp\b|documentation|website|manual|\bfaqs?\b|release notes|what is new|^visit |support center|check for updates|^about /i

/* ------------------------------------------------- games and the desktop */

/**
 * A lot of what is installed never reaches the Start menu. Games above all:
 * a launcher puts its game on the desktop, or only in its own library. So the
 * list also takes in the desktop's shortcuts and what Steam and Epic say they
 * have installed. Each of these opens exactly as a double-click would.
 */

/** Launcher link schemes. A desktop ".url" is only an app if it is one of these. */
const GAME_SCHEME = /^(steam|com\.epicgames\.launcher|uplay|origin2?|battlenet|goggalaxy|riotclient):/i
/** Where games get installed, as seen inside a shortcut's target path. */
const GAME_PATH = /\\(games|steamapps|gog games|riot games)\\/i

async function desktopShortcuts() {
  const roots = [
    join(homedir(), 'Desktop'),
    join(process.env.PUBLIC ?? 'C:\\Users\\Public', 'Desktop'),
    ...(process.env.OneDrive ? [join(process.env.OneDrive, 'Desktop')] : []),
  ]
  const out = []
  for (const root of roots) {
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (!e.isFile() || NOT_AN_APP.test(e.name)) continue
      const full = join(root, e.name)
      try {
        if (/\.url$/i.test(e.name)) {
          // A web link is not a program; a launcher link is a game.
          const url = /^URL=(.+)$/m.exec(await readFile(full, 'utf8'))?.[1]?.trim() ?? ''
          if (GAME_SCHEME.test(url)) out.push({ name: e.name.replace(/\.url$/i, ''), path: full, game: true })
        } else if (/\.lnk$/i.test(e.name)) {
          // The target path sits in the shortcut as plain text, in one of two
          // encodings. Looking for a games folder in it is enough to tell.
          const raw = await readFile(full)
          const game = GAME_PATH.test(raw.toString('latin1')) || GAME_PATH.test(raw.toString('utf16le'))
          out.push({ name: e.name.replace(/\.lnk$/i, ''), path: full, game })
        }
      } catch {
        /* unreadable shortcut: leave it out */
      }
    }
  }
  return out
}

function regValue(key, name) {
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', key, '/v', name], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      const m = err ? null : new RegExp(`${name}\\s+REG_\\w+\\s+(.+)`).exec(String(stdout))
      resolve(m ? m[1].trim() : '')
    })
  })
}

/** Tools Steam installs alongside games, which nobody wants in a menu. */
const STEAM_NOISE = /redistributable|steamworks|proton|steam linux runtime|dedicated server/i

async function steamGames() {
  const home = (await regValue('HKCU\\Software\\Valve\\Steam', 'SteamPath')).replace(/\//g, '\\')
  if (!home) return []
  const libraries = new Set([home])
  try {
    const vdf = await readFile(join(home, 'steamapps', 'libraryfolders.vdf'), 'utf8')
    for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) libraries.add(m[1].replace(/\\\\/g, '\\'))
  } catch {
    /* one library, the default */
  }
  const out = []
  for (const lib of libraries) {
    let files
    try {
      files = await readdir(join(lib, 'steamapps'))
    } catch {
      continue
    }
    for (const f of files) {
      if (!/^appmanifest_\d+\.acf$/i.test(f)) continue
      try {
        const text = await readFile(join(lib, 'steamapps', f), 'utf8')
        const id = /"appid"\s+"(\d+)"/.exec(text)?.[1]
        const name = /"name"\s+"([^"]+)"/.exec(text)?.[1]
        if (id && name && !STEAM_NOISE.test(name)) out.push({ name, path: `steam://rungameid/${id}`, game: true })
      } catch {
        /* a manifest mid-update */
      }
    }
  }
  return out
}

async function epicGames() {
  const dir = join(process.env.ProgramData ?? 'C:\\ProgramData', 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests')
  let files
  try {
    files = await readdir(dir)
  } catch {
    return []
  }
  const out = []
  const safe = (s) => /^[\w.-]+$/.test(String(s ?? ''))
  for (const f of files) {
    if (!/\.item$/i.test(f)) continue
    try {
      const m = JSON.parse(await readFile(join(dir, f), 'utf8'))
      if (!m.DisplayName || m.bIsIncompleteInstall) continue
      if (!safe(m.CatalogNamespace) || !safe(m.CatalogItemId) || !safe(m.AppName)) continue
      out.push({
        name: String(m.DisplayName),
        path: `com.epicgames.launcher://apps/${m.CatalogNamespace}%3A${m.CatalogItemId}%3A${m.AppName}?action=launch&silent=true`,
        game: true,
      })
    } catch {
      /* not a manifest we can read */
    }
  }
  return out
}

/** Every program shortcut in the Start menu — i.e. what is actually installed. */
async function startMenu() {
  if (Date.now() - shortcuts.at < 60_000) return shortcuts.list
  // Asking Windows for the list takes seconds on a busy machine. Once there
  // is a list, answer with it straight away and bring it up to date behind.
  if (shortcuts.list.length) {
    refreshing ??= scanStartMenu().finally(() => {
      refreshing = null
    })
    return shortcuts.list
  }
  refreshing ??= scanStartMenu().finally(() => {
    refreshing = null
  })
  return refreshing
}

let refreshing = null

async function scanStartMenu() {
  const roots = [
    join(process.env.ProgramData ?? 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  ]
  const list = []
  for (const root of roots) await walk(root, 3, list)
  // Shortcut files miss everything installed from the Microsoft Store, which
  // has no .lnk at all. Windows' own list of what the Start menu shows covers
  // both kinds, and each entry opens through the Apps folder by its id.
  const known = new Set(list.map((s) => squash(s.name)))
  const add = (app) => {
    const key = squash(app.name)
    if (!key) return
    if (!known.has(key)) {
      known.add(key)
      list.push(app)
    } else if (app.game) {
      // Already listed from the Start menu; it is still a game.
      const twin = list.find((s) => squash(s.name) === key)
      if (twin) twin.game = true
    }
  }
  for (const app of await startApps()) add(app)
  // And what the Start menu never hears about.
  const extra = await Promise.all([
    desktopShortcuts().catch(() => []),
    steamGames().catch(() => []),
    epicGames().catch(() => []),
  ])
  for (const app of extra.flat()) add(app)
  shortcuts = { at: Date.now(), list }
  return list
}

/** Every application Windows lists in Start, Store apps included. */
function startApps() {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-StartApps | ConvertTo-Json -Compress'],
      { timeout: 15000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve([])
        try {
          const parsed = JSON.parse(String(stdout) || '[]')
          resolve(
            (Array.isArray(parsed) ? parsed : [parsed])
              .filter((a) => a?.Name && a?.AppID && !NOT_AN_APP.test(a.Name))
              .map((a) => ({ name: String(a.Name), path: `shell:AppsFolder\\${a.AppID}` })),
          )
        } catch {
          resolve([])
        }
      },
    )
  })
}

const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/** Best Start-menu match for a spoken name: exact, then prefix, then contains. */
function matchShortcut(list, wanted) {
  const w = squash(wanted)
  if (!w) return null
  const scored = list
    .map((s) => {
      const n = squash(s.name)
      const score = n === w ? 3 : n.startsWith(w) ? 2 : n.includes(w) || w.includes(n) ? 1 : 0
      return { s, score, len: n.length }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.len - b.len)
  return scored[0]?.s ?? null
}

export async function openApp(name) {
  if (!WIN) return fail('Opening applications is only available on Windows.')
  const wanted = String(name ?? '').trim().slice(0, 80)
  if (!wanted) return fail('No application was named.')

  const builtIn = BUILT_IN[squash(wanted)]
  if (builtIn) {
    const started = builtIn.endsWith(':') ? await shellOpen(builtIn) : await launch(builtIn)
    // wt.exe is not on every machine; fall through to the Start menu if absent.
    if (started) return ok(`Opened ${wanted}.`)
  }

  const hit = matchShortcut(await startMenu(), wanted)
  if (hit && (await shellOpen(hit.path))) return ok(`Opened ${hit.name}.`)
  return fail(`No installed application matches "${wanted}".`)
}

/** Names of installed applications, for "what can you open". */
export async function listApps() {
  if (!WIN) return []
  const names = new Set((await startMenu()).map((s) => s.name))
  return [...names].sort((a, b) => a.localeCompare(b))
}

/* ------------------------------------------------------------- the app menu */

/** Where the menu's icons are kept between runs. Ours alone; safe to delete. */
export const ICON_DIR = join(tmpdir(), 'vesper-app-icons')
const iconId = (path) => createHash('sha1').update(path.toLowerCase()).digest('hex')

let iconsBusy = false

/**
 * Pull each program's own icon out of its shortcut, once, into ICON_DIR.
 *
 * Only for ordinary shortcuts. Store apps keep their artwork inside their
 * package rather than in a file Windows will hand over this way, so they get
 * a lettered tile in the menu instead of a wrong picture.
 */
async function harvestIcons(entries) {
  if (iconsBusy || entries.length === 0) return
  iconsBusy = true
  const listFile = join(ICON_DIR, `todo-${randomBytes(6).toString('hex')}.json`)
  try {
    await mkdir(ICON_DIR, { recursive: true })
    await writeFile(listFile, JSON.stringify(entries), 'utf8')
    await powershell(
      `
Add-Type -AssemblyName System.Drawing
$shell = New-Object -ComObject WScript.Shell
$items = Get-Content -Raw -Encoding UTF8 -LiteralPath ${psQuote(listFile)} | ConvertFrom-Json
foreach ($i in $items) {
  $out = Join-Path ${psQuote(ICON_DIR)} ($i.id + '.png')
  if (Test-Path -LiteralPath $out) { continue }
  try {
    $src = ''
    if ($i.path -like '*.url') {
      $m = Select-String -LiteralPath $i.path -Pattern '^IconFile=(.+)$' | Select-Object -First 1
      if ($m) { $src = $m.Matches[0].Groups[1].Value.Trim() }
    } else {
      $link = $shell.CreateShortcut($i.path)
      $src = $link.TargetPath
      $loc = [Environment]::ExpandEnvironmentVariables(($link.IconLocation -split ',')[0])
      if ($loc -and (Test-Path -LiteralPath $loc)) { $src = $loc }
    }
    if (-not $src -or -not (Test-Path -LiteralPath $src)) { $src = $i.path }
    $icon = [System.Drawing.Icon]::ExtractAssociatedIcon($src)
    $bmp = $icon.ToBitmap()
    $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose(); $icon.Dispose()
  } catch {}
}
`,
      90000,
    )
  } catch {
    /* no icons is a cosmetic loss, never a failure */
  } finally {
    await rm(listFile, { force: true }).catch(() => {})
    iconsBusy = false
  }
}

/**
 * Everything the app menu shows: each installed application once, by name,
 * with the id of its icon when one has been extracted.
 */
export async function appMenu() {
  if (!WIN || !PC_CONTROL) return []
  const list = await startMenu()
  let have = new Set()
  try {
    have = new Set((await readdir(ICON_DIR)).map((f) => f.replace(/\.png$/i, '')))
  } catch {
    /* first run: the folder is not there yet */
  }
  const seen = new Set()
  const apps = []
  const missing = []
  for (const s of list) {
    const key = squash(s.name)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const shortcut = /\.(lnk|url)$/i.test(s.path)
    const id = shortcut ? iconId(s.path) : null
    if (id && !have.has(id)) missing.push({ id, path: s.path })
    apps.push({ name: s.name, icon: id && have.has(id) ? id : null, game: Boolean(s.game) })
  }
  // In the background: the menu opens now with what is ready, and has the
  // rest the next time it is opened.
  if (missing.length) void harvestIcons(missing)
  return apps.sort((a, b) => a.name.localeCompare(b.name))
}

/** The bytes of one harvested icon, or null. The id is a hash we issued. */
export async function appIcon(id) {
  if (!/^[a-f0-9]{40}$/.test(String(id ?? ''))) return null
  try {
    return await readFile(join(ICON_DIR, `${id}.png`))
  } catch {
    return null
  }
}

/* ----------------------------------------------------------------- windows */

/**
 * The windows on screen, the way the taskbar sees them.
 *
 * Asking each process for its "main window" misses half of them: every Store
 * app's window belongs to one shared host process, and Explorer owns the
 * desktop as well as the folders. So this walks the real list of top-level
 * windows and keeps the ones a person would call a window — visible, titled,
 * not a tool palette, not hidden by Windows itself.
 */
const WINDOW_API = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class VesperWin {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int s);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public static List<string[]> List() {
    var found = new List<string[]>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;
      if ((GetWindowLong(h, -20) & 0x80) != 0) return true;
      int cloaked = 0;
      DwmGetWindowAttribute(h, 14, out cloaked, 4);
      if (cloaked != 0) return true;
      var title = new StringBuilder(512);
      GetWindowText(h, title, 512);
      if (title.Length == 0) return true;
      var cls = new StringBuilder(256);
      GetClassName(h, cls, 256);
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      found.Add(new string[] { h.ToInt64().ToString(), pid.ToString(), cls.ToString(), title.ToString() });
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
`

/** Parts of Windows' own furniture. Closing these is closing the desktop. */
const SHELL_CLASSES = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'Windows.UI.Core.CoreWindow',
])

/** VESPER's own window, which "close everything" must never include. */
const isSelf = (title) => /^VESPER/i.test(title)

export async function listWindows() {
  if (!WIN) return []
  const result = await powershell(
    `${WINDOW_API}
$rows = foreach ($w in [VesperWin]::List()) {
  $p = Get-Process -Id ([int]$w[1]) -ErrorAction SilentlyContinue
  [pscustomobject]@{ h = $w[0]; cls = $w[2]; title = $w[3]; proc = $(if ($p) { $p.ProcessName } else { '' }) }
}
ConvertTo-Json @($rows) -Compress
`,
  )
  if (!result.ok) return []
  try {
    const parsed = JSON.parse(result.out || '[]')
    return (Array.isArray(parsed) ? parsed : [parsed])
      .filter((w) => w && /^\d+$/.test(String(w.h)) && !SHELL_CLASSES.has(w.cls))
      .map((w) => ({
        handle: String(w.h),
        title: String(w.title ?? ''),
        proc: String(w.proc ?? ''),
        self: isSelf(String(w.title ?? '')),
      }))
  } catch {
    return []
  }
}

/** What people call a program, against what its process is actually named. */
const WINDOW_ALIASES = {
  'file explorer': 'explorer',
  files: 'explorer',
  folder: 'explorer',
  folders: 'explorer',
  edge: 'msedge',
  'microsoft edge': 'msedge',
  'google chrome': 'chrome',
  word: 'winword',
  'microsoft word': 'winword',
  powerpoint: 'powerpnt',
  'vs code': 'code',
  'visual studio code': 'code',
  'task manager': 'taskmgr',
  'command prompt': 'cmd',
  terminal: 'windowsterminal',
  'windows terminal': 'windowsterminal',
  paint: 'mspaint',
  settings: 'systemsettings',
}

const EVERYTHING = new Set(['all', 'everything', 'all windows', 'every window', 'all apps'])

/**
 * Which open windows a spoken name means. The program's own name wins; only
 * if no program is called that does a word in a window's title count, so
 * "close chrome" does not also close a document that mentions Chrome.
 */
export function matchWindows(windows, name) {
  const wanted = squash(String(name ?? ''))
  if (!wanted) return []
  if (EVERYTHING.has(wanted)) return windows.filter((w) => !w.self)
  const proc = WINDOW_ALIASES[wanted] ?? wanted.replace(/ /g, '')
  // He may be asked to close himself by name, and only by name.
  if (/\bvesper\b|\bj a r v i s\b/.test(wanted)) return windows.filter((w) => w.self)
  const pool = windows.filter((w) => !w.self)
  const byProc = pool.filter((w) => w.proc.toLowerCase() === proc)
  if (byProc.length) return byProc
  return pool.filter((w) => ` ${squash(w.title)} `.includes(` ${wanted} `))
}

const SHOW = { minimize: 6, maximize: 3, restore: 9 }
export const WINDOW_ACTIONS = ['close', 'minimize', 'maximize', 'restore', 'focus']

const describe = (hits) => {
  const names = [...new Set(hits.map((w) => w.title.split(' - ').pop().trim() || w.proc))]
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ')
}

/**
 * Close, minimise, maximise, restore or bring forward the windows of a named
 * program. Closing is the polite kind — the same message the X button sends —
 * so a document with unsaved changes still gets to ask about them.
 */
export async function windowAction(name, action = 'close') {
  if (!WIN) return fail('Window control is only available on Windows.')
  if (!WINDOW_ACTIONS.includes(action)) return fail(`Window actions are: ${WINDOW_ACTIONS.join(', ')}.`)
  const hits = matchWindows(await listWindows(), name)
  if (!hits.length) return fail(`No open window matches "${String(name ?? '').slice(0, 80)}".`)

  // Handles came from Windows a moment ago and are digits only; checked in
  // listWindows. They are the one thing interpolated into the script.
  const handles = hits.map((w) => w.handle).join(',')
  const body =
    action === 'close'
      ? '[void][VesperWin]::PostMessage([IntPtr]$h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)'
      : action === 'focus'
        ? '[void][VesperWin]::ShowWindowAsync([IntPtr]$h, 9); [void][VesperWin]::SetForegroundWindow([IntPtr]$h)'
        : `[void][VesperWin]::ShowWindowAsync([IntPtr]$h, ${SHOW[action]})`
  const done = await powershell(`${WINDOW_API}\nforeach ($h in @(${handles})) { ${body} }`)
  if (!done.ok) return fail('Windows did not accept that.')

  const what = describe(hits)
  if (action === 'close') {
    return ok(`Closed ${what}. Anything with unsaved work will ask before it goes.`)
  }
  const verb = { minimize: 'Minimised', maximize: 'Maximised', restore: 'Restored', focus: 'Brought forward' }[action]
  return ok(`${verb} ${what}.`)
}

/* ----------------------------------------------------------- administrator */

/** Long enough for any sensible command, short enough to read before approving. */
const ADMIN_MAX = 3000

/**
 * Run one PowerShell command as administrator.
 *
 * This function does not decide whether that is allowed — its caller must
 * already hold the owner's approval from the dashboard. What it adds is the
 * second lock, which is not ours to remove: the command is started through
 * Windows' own elevation prompt, so nothing runs with administrator rights
 * until the person at the machine says yes to Windows as well.
 *
 * The command travels as an encoded argument rather than through a script
 * file, so there is no file on disk that something else could swap between
 * the approval and the run.
 */
export async function runElevated(command) {
  if (!WIN) return fail('Administrator commands are only available on Windows.')
  if (!ADMIN) return fail('Administrator access is switched off. Set VESPER_ADMIN=1 to allow it.')
  const text = String(command ?? '').trim()
  if (!text) return fail('No command was given.')
  if (text.length > ADMIN_MAX) return fail('That command is too long to review and approve.')

  const outFile = join(tmpdir(), `vesper-admin-${randomBytes(8).toString('hex')}.txt`)
  const inner =
    `$ErrorActionPreference = 'Continue'\n` +
    `& {\n${text}\n} *>&1 | Out-String -Width 200 | Set-Content -LiteralPath ${psQuote(outFile)} -Encoding UTF8\n`
  const encoded = Buffer.from(inner, 'utf16le').toString('base64')
  const result = await powershell(
    `
try {
  $p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}'
  exit $p.ExitCode
} catch {
  exit 1223
}
`,
    5 * 60_000,
  )
  let output = ''
  try {
    output = (await readFile(outFile, 'utf8')).replace(/^﻿/, '').trim()
  } catch {
    /* nothing was written: it never started, or it printed nothing */
  }
  await rm(outFile, { force: true }).catch(() => {})

  if (result.code === 1223) return fail('It was declined at the Windows administrator prompt, so nothing ran.')
  const shown = output.length > 4000 ? `${output.slice(0, 4000)}\n… (cut short)` : output
  if (!result.ok) return fail(shown || 'The command did not finish successfully.')
  return ok(shown || 'Done. The command printed nothing.')
}

/* ----------------------------------------------------------------- folders */

const FOLDERS = {
  home: () => homedir(),
  desktop: () => join(homedir(), 'Desktop'),
  documents: () => join(homedir(), 'Documents'),
  downloads: () => join(homedir(), 'Downloads'),
  pictures: () => join(homedir(), 'Pictures'),
  music: () => join(homedir(), 'Music'),
  videos: () => join(homedir(), 'Videos'),
  computer: () => 'shell:MyComputerFolder',
  'recycle bin': () => 'shell:RecycleBinFolder',
}
export const FOLDER_NAMES = Object.keys(FOLDERS)

export async function openFolder(which) {
  if (!WIN) return fail('Opening folders is only available on Windows.')
  const key = squash(String(which ?? 'home'))
  const resolve = FOLDERS[key]
  if (!resolve) return fail(`Unknown folder "${which}". Known: ${FOLDER_NAMES.join(', ')}.`)
  return (await shellOpen(resolve())) ? ok(`Opened ${key}.`) : fail(`Could not open ${key}.`)
}

/* ---------------------------------------------------------------- websites */

export async function openWebsite(url) {
  if (!WIN) return fail('Opening websites is only available on Windows.')
  const raw = String(url ?? '').trim()
  // Anything that names a scheme other than http(s) — file:, ms-settings:,
  // javascript: — is refused outright, before a bare domain gets "https://"
  // put in front of it. Otherwise "file:///C:/x" becomes a web address whose
  // host is "file", which is wrong twice over.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^https?:\/\//i.test(raw)) {
    return fail('Only http and https addresses can be opened.')
  }
  let parsed
  try {
    parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    return fail('That is not a web address.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return fail('Only http and https addresses can be opened.')
  }
  // A real site has a dotted name. This also stops a stray word or a Windows
  // path from being handed to the browser as though it were one.
  if (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost') {
    return fail('That is not a web address.')
  }
  return (await shellOpen(parsed.href)) ? ok(`Opened ${parsed.hostname}.`) : fail('The browser did not open.')
}

/* ---------------------------------------------------------------- settings */

const SETTINGS = {
  home: '',
  display: 'display',
  sound: 'sound',
  notifications: 'notifications',
  power: 'powersleep',
  battery: 'batterysaver',
  storage: 'storagesense',
  bluetooth: 'bluetooth',
  wifi: 'network-wifi',
  network: 'network-status',
  personalization: 'personalization',
  background: 'personalization-background',
  apps: 'appsfeatures',
  accounts: 'yourinfo',
  time: 'dateandtime',
  language: 'regionlanguage',
  privacy: 'privacy',
  update: 'windowsupdate',
  about: 'about',
}
export const SETTINGS_PAGES = Object.keys(SETTINGS)

export async function openSettings(page) {
  if (!WIN) return fail('Windows settings are only available on Windows.')
  const key = squash(String(page ?? 'home')) || 'home'
  const target = SETTINGS[key]
  if (target === undefined) {
    return fail(`Unknown settings page "${page}". Known: ${SETTINGS_PAGES.join(', ')}.`)
  }
  return (await shellOpen(`ms-settings:${target}`))
    ? ok(key === 'home' ? 'Opened Settings.' : `Opened ${key} settings.`)
    : fail('Settings did not open.')
}

/* ------------------------------------------------------------------ volume */

/** Virtual-key codes for the keyboard's own volume keys. */
const VOLUME_KEYS = { mute: 173, down: 174, up: 175 }

export async function volume(direction, steps = 5) {
  if (!WIN) return fail('Volume control is only available on Windows.')
  const key = VOLUME_KEYS[direction]
  if (!key) return fail('Volume takes up, down or mute.')
  const presses = direction === 'mute' ? 1 : Math.max(1, Math.min(25, Math.round(Number(steps) || 5)))
  // The numbers are our own constants, never caller text, so there is nothing
  // here for a shell to misread.
  const script = `$s = New-Object -ComObject WScript.Shell; 1..${presses} | ForEach-Object { $s.SendKeys([char]${key}) }`
  const done = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
  if (!done) return fail('The volume did not change.')
  return ok(direction === 'mute' ? 'Toggled mute.' : `Volume ${direction} by about ${presses * 2} percent.`)
}

/* ------------------------------------------------------------------- power */

export const POWER_ACTIONS = ['lock', 'sleep', 'restart', 'shutdown', 'cancel']

export async function power(action) {
  if (!WIN) return fail('Power control is only available on Windows.')
  switch (action) {
    case 'lock':
      return (await run('rundll32.exe', ['user32.dll,LockWorkStation']))
        ? ok('The screen is locked.')
        : fail('The screen did not lock.')
    case 'sleep':
      return (await launch('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']))
        ? ok('Going to sleep.')
        : fail('The computer did not go to sleep.')
    case 'shutdown':
    case 'restart': {
      const flag = action === 'shutdown' ? '/s' : '/r'
      const note = `VESPER: ${action} in ${POWER_DELAY} seconds. Say or press cancel to stop it.`
      return (await run('shutdown.exe', [flag, '/t', String(POWER_DELAY), '/c', note]))
        ? ok(`The computer will ${action === 'shutdown' ? 'shut down' : 'restart'} in ${POWER_DELAY} seconds unless cancelled.`)
        : fail(`The ${action} could not be scheduled.`)
    }
    case 'cancel':
      return (await run('shutdown.exe', ['/a']))
        ? ok('The shutdown is cancelled.')
        : fail('There was no shutdown to cancel.')
    default:
      return fail(`Power takes one of: ${POWER_ACTIONS.join(', ')}.`)
  }
}

/* ------------------------------------------------------------ one dispatcher */

/** The dashboard's buttons call this over HTTP; the tools below call it too. */
export async function pcAction(kind, value, extra) {
  if (!PC_CONTROL) return fail('PC control is switched off. Set VESPER_PC_CONTROL=1 to allow it.')
  switch (kind) {
    case 'app':
      return openApp(value)
    case 'folder':
      return openFolder(value)
    case 'website':
      return openWebsite(value)
    case 'settings':
      return openSettings(value)
    case 'volume':
      return volume(value, extra)
    case 'power':
      return power(value)
    case 'window':
      return windowAction(value, extra ?? 'close')
    default:
      return fail('Unknown action.')
  }
}

/* -------------------------------------------------------------- VESPER tools */

const reply = (result) => ({
  isError: !result.ok,
  content: [{ type: 'text', text: result.message }],
})

/**
 * The same actions, as tools the model can call — so "open my downloads" and
 * "turn it down a bit" work by voice. Only built when PC control is on.
 */
/**
 * How many administrator approvals are on screen waiting for an answer. The
 * desktop tools read this and refuse to press anything while it is not zero:
 * the one who asked for approval must never be the one who gives it.
 */
let approvals = 0
export const approvalPending = () => approvals > 0

export function pcServer({ ask, send } = {}) {
  /**
   * Tell the dashboard something was opened, so it can show the launch in
   * VESPER's own style (see ui/Launch.tsx). Only when it actually opened.
   */
  const launched = (result, kind, name) => {
    if (result?.ok) send?.({ type: 'opened', kind, name: String(name ?? '').slice(0, 120) })
    return result
  }
  const adminTools = ADMIN
    ? [
        tool(
          'run_as_admin',
          'Run one PowerShell command with administrator rights. Use ONLY when the task ' +
            'cannot be done without them (installing for all users, services, system ' +
            'settings, protected folders). The exact command is shown to the user on screen ' +
            'and nothing runs unless they press Approve there and then accept the Windows ' +
            'prompt. Before calling, tell them in one short sentence what you are about to ' +
            'ask approval for. To start a program as administrator, the command is ' +
            'Start-Process with its path.',
          {
            command: z.string().describe('The PowerShell to run, exactly as it will be shown.'),
            reason: z.string().describe('One plain sentence: what this does and why, for the approval box.'),
          },
          async (a) => {
            if (!ask) return reply(fail('The dashboard is not connected, so nobody can approve this.'))
            // The page gives up on a turn that sends it nothing for two
            // minutes. Reading a command and answering Windows can take
            // longer than that, so say "still here" while we wait.
            const alive = setInterval(() => send?.({ type: 'waiting' }), 30_000)
            approvals++
            try {
              let answer
              try {
                answer = await ask('confirm', { reason: a.reason, command: a.command }, 90_000)
              } catch {
                return reply(fail('Nobody approved it on screen in time, so nothing ran.'))
              }
              if (answer?.approved !== true) return reply(fail('They declined on screen. Nothing ran.'))
              return reply(await runElevated(a.command))
            } finally {
              approvals--
              clearInterval(alive)
            }
          },
        ),
      ]
    : []

  return createSdkMcpServer({
    name: 'vesper_pc',
    version: '1.0.0',
    instructions:
      "Controls for the user's own computer: open and close applications and windows, " +
      'open folders, websites and settings pages, change the volume, lock, sleep, restart ' +
      'or shut down.',
    alwaysLoad: true,
    tools: [
      ...adminTools,
      tool(
        'close_app',
        'Close the open windows of a program by name, e.g. "chrome", "notepad", "spotify", ' +
          '"file explorer" — or "all" for every window. This is the same as pressing X: a ' +
          'program with unsaved work will ask the user first.',
        { name: z.string().describe('The program or window name as a person would say it, or "all".') },
        async (a) => reply(await pcAction('window', a.name, 'close')),
      ),
      tool(
        'window',
        'Minimise, maximise, restore or bring forward the windows of a program by name.',
        {
          name: z.string(),
          action: z.enum(['minimize', 'maximize', 'restore', 'focus']),
        },
        async (a) => reply(await pcAction('window', a.name, a.action)),
      ),
      tool(
        'list_windows',
        'List the windows that are open on the computer right now.',
        {},
        async () => {
          const open = (await listWindows()).filter((w) => !w.self)
          return {
            content: [
              { type: 'text', text: open.map((w) => `${w.title} (${w.proc})`).join('\n') || 'No windows are open.' },
            ],
          }
        },
      ),
      tool(
        'show_app_menu',
        'Open the on-screen menu of every installed application, for the user to browse.',
        {},
        async () => {
          send?.({ type: 'apps' })
          return { content: [{ type: 'text', text: 'The application menu is open.' }] }
        },
      ),
      tool(
        'diagnose_computer',
        'Run a full health check of this PC: disk space and drive health, memory, network, ' +
          'firewall, antivirus, Windows Update, start-up programs, crashes and unclean ' +
          'shutdowns. Read-only; takes about twenty seconds. The full report appears on ' +
          'their screen by itself, so do NOT read it out or put it on a blade: say the ' +
          'headline and the one or two things that matter, in a sentence or two.',
        {},
        async () => {
          // Twenty seconds of silence would look like a hang to the page.
          const alive = setInterval(() => send?.({ type: 'waiting' }), 8000)
          send?.({ type: 'diagnosis', running: true })
          try {
            const report = await diagnose()
            if (!report) {
              send?.({ type: 'diagnosis', running: false })
              return reply(fail('The health check could not run on this computer.'))
            }
            send?.({ type: 'diagnosis', report })
            return { content: [{ type: 'text', text: `${reportText(report)}\nThe full report is on their screen.` }] }
          } finally {
            clearInterval(alive)
          }
        },
      ),
      tool(
        'open_app',
        'Open an installed application on the computer by name, e.g. "notepad", "chrome", ' +
          '"spotify", "whatsapp", "task manager". This starts the real program on the PC, ' +
          'not a web page. If nothing matches, say so plainly; use list_apps to see what is ' +
          'installed.',
        { name: z.string().describe('The application name as a person would say it.') },
        async (a) => reply(launched(await pcAction('app', a.name), 'app', a.name)),
      ),
      tool(
        'list_apps',
        'List the applications installed on the computer (from the Start menu).',
        {},
        async () => ({ content: [{ type: 'text', text: (await listApps()).join('\n') || 'None found.' }] }),
      ),
      tool(
        'open_folder',
        `Open one of the user's folders in File Explorer. One of: ${FOLDER_NAMES.join(', ')}.`,
        { folder: z.string() },
        async (a) => reply(launched(await pcAction('folder', a.folder), 'folder', a.folder)),
      ),
      tool(
        'open_website',
        "Open a web address in the user's default browser, in a new tab on their screen.",
        { url: z.string().describe('An http(s) address or a bare domain.') },
        async (a) => reply(launched(await pcAction('website', a.url), 'website', a.url)),
      ),
      tool(
        'open_settings',
        `Open a page of Windows Settings. One of: ${SETTINGS_PAGES.join(', ')}.`,
        { page: z.string().optional() },
        async (a) => reply(launched(await pcAction('settings', a.page ?? 'home'), 'settings', a.page ?? 'home')),
      ),
      tool(
        'set_volume',
        'Turn the system volume up or down, or toggle mute. Each step is about two percent.',
        {
          direction: z.enum(['up', 'down', 'mute']),
          steps: z.number().optional().describe('How many steps; default 5.'),
        },
        async (a) => reply(await pcAction('volume', a.direction, a.steps)),
      ),
      tool(
        'media',
        'Control whatever is playing on the PC (Spotify, YouTube in a browser, any media ' +
          'player): play_pause, play, pause, next, previous, stop — or now_playing to hear ' +
          'what it is. Works whichever window is in front.',
        { action: z.enum(MEDIA_ACTIONS) },
        async (a) => reply(await media(a.action)),
      ),
      tool(
        'power',
        'Lock the screen, put the computer to sleep, restart it or shut it down. Restart and ' +
          'shutdown happen after a thirty second warning and "cancel" calls them off. Only ' +
          'use this when the user has clearly asked for it.',
        { action: z.enum(['lock', 'sleep', 'restart', 'shutdown', 'cancel']) },
        async (a) => reply(await pcAction('power', a.action)),
      ),
    ],
  })
}
