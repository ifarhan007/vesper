/**
 * Whatever is playing on the PC: Spotify, YouTube in a browser, the Media
 * Player, anything that shows up in Windows' own media overlay.
 *
 * Windows keeps a list of "media sessions" (the thing the volume flyout and
 * the lock screen show), and every well-behaved player registers one. Reading
 * and steering those is far better than pressing media keys blind: it can say
 * what is playing, and it reaches the player even when another window has the
 * keyboard.
 *
 * One session is never touched: VESPER's own window, whose boot music and
 * ambient score register like any other player. Left in, "pause the music"
 * paused VESPER's ambience and left the song playing.
 */

import { execFile } from 'node:child_process'

const WIN = process.platform === 'win32'

export const MEDIA_ACTIONS = ['now_playing', 'play_pause', 'play', 'pause', 'next', 'previous', 'stop']

/** WinRT's async calls, awaited from PowerShell 5.1. */
const PRELUDE = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation` + '`' + String.raw`1' })[0]
function Await($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $null = $task.Wait(5000); $task.Result }
$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
$PropsType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties]
# Every session but VESPER's own window, the one playing first.
$found = @()
foreach ($s in $mgr.GetSessions()) {
  $p = Await ($s.TryGetMediaPropertiesAsync()) $PropsType
  if ($p.Title -match '^\s*VESPER\s*$') { continue }
  $found += [pscustomobject]@{ s = $s; p = $p; status = "$($s.GetPlaybackInfo().PlaybackStatus)" }
}
$pick = @($found | Sort-Object { if ($_.status -eq 'Playing') { 0 } else { 1 } })[0]
`

/** Our own fixed scripts only: the action picks one of these, nothing else reaches the shell. */
const ACT = {
  play_pause: 'TryTogglePlayPauseAsync',
  play: 'TryPlayAsync',
  pause: 'TryPauseAsync',
  next: 'TrySkipNextAsync',
  previous: 'TrySkipPreviousAsync',
  stop: 'TryStopAsync',
}

function script(action) {
  const report = String.raw`
if (-not $pick) { '{"none":true}'; return }
[pscustomobject]@{ app = $pick.s.SourceAppUserModelId; title = $pick.p.Title; artist = $pick.p.Artist; status = $pick.status; done = $done } | ConvertTo-Json -Compress`
  if (action === 'now_playing') return `${PRELUDE}\n$done = $true\n${report}`
  return `${PRELUDE}
$done = $false
if ($pick) { $done = Await ($pick.s.${ACT[action]}()) ([bool]) }
${report}`
}

function powershell(text, timeout = 12000) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(text, 'utf16le').toString('base64')],
      { timeout, windowsHide: true },
      (err, stdout) => resolve(err ? null : String(stdout ?? '').trim()),
    )
  })
}

/** Media keys, for when Windows lists no session at all. Same codes the volume keys use. */
const KEYS = { play_pause: 179, play: 179, pause: 179, next: 176, previous: 177, stop: 178 }

async function pressKey(action) {
  const code = KEYS[action]
  if (!code) return false
  return (await powershell(`(New-Object -ComObject WScript.Shell).SendKeys([char]${code})`)) !== null
}

const describe = (m) => {
  const what = [m.title, m.artist].filter(Boolean).join(' by ')
  const app = String(m.app ?? '').replace(/\.exe$/i, '').replace(/^.*[\\!]/, '')
  return `${what || 'something'}${app ? ` (${app})` : ''}`
}

/** Returns { ok, message } like the other PC actions. */
export async function media(action) {
  if (!WIN) return { ok: false, message: 'Media control is only available on Windows.' }
  if (!MEDIA_ACTIONS.includes(action)) return { ok: false, message: `Media takes one of: ${MEDIA_ACTIONS.join(', ')}.` }

  const raw = await powershell(script(action))
  let m = null
  try {
    m = raw ? JSON.parse(raw.split('\n').pop()) : null
  } catch {
    m = null
  }

  if (!m || m.none) {
    if (action === 'now_playing') return { ok: true, message: 'Nothing is playing that Windows can see.' }
    // No session to steer: a plain media key still reaches most players.
    return (await pressKey(action))
      ? { ok: true, message: `Sent the ${action.replace('_', '/')} media key.` }
      : { ok: false, message: 'Nothing is playing, and the media key could not be sent.' }
  }

  if (action === 'now_playing') {
    return { ok: true, message: `${m.status === 'Playing' ? 'Playing' : `${m.status}:`} ${describe(m)}.` }
  }
  if (!m.done) {
    // The player refused the command (some do not allow skipping); the key may still work.
    if (await pressKey(action)) return { ok: true, message: `Sent the ${action.replace('_', '/')} media key to ${describe(m)}.` }
    return { ok: false, message: `${describe(m)} did not accept that.` }
  }
  const verb = { play_pause: 'Toggled', play: 'Playing', pause: 'Paused', next: 'Skipped to the next track on', previous: 'Back to the previous track on', stop: 'Stopped' }[action]
  return { ok: true, message: `${verb} ${describe(m)}.` }
}
