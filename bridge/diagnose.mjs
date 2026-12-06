/**
 * "Diagnose my computer": a health check of the PC, read-only.
 *
 * One PowerShell pass gathers the facts — disks, memory, network, firewall,
 * antivirus, updates, start-up programs, crashes and unclean shutdowns from
 * the event log — and the rules below turn them into checks a person can read.
 * Nothing here changes anything, and nothing needs administrator rights: a
 * fact Windows will not give a normal user is reported as "unavailable" rather
 * than guessed.
 *
 * The result goes two places: to the model as a few lines of text (so he can
 * say what matters), and to the screen as a report (so the detail is there to
 * read without him reciting it).
 */

import { execFile } from 'node:child_process'
import { temperatures } from './system.mjs'

const WIN = process.platform === 'win32'

/** Every section stands alone: one failing leaves its key null and the rest intact. */
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$out = [ordered]@{}
function Try-Get($name, [scriptblock]$block) { try { $out[$name] = & $block } catch { $out[$name] = $null } }

Try-Get 'disks' { @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { [ordered]@{ name = $_.DeviceID; size = [double]$_.Size; free = [double]$_.FreeSpace } }) }
Try-Get 'drives' { @(Get-PhysicalDisk | ForEach-Object { [ordered]@{ name = $_.FriendlyName; health = "$($_.HealthStatus)"; media = "$($_.MediaType)"; size = [double]$_.Size } }) }
Try-Get 'memory' { $o = Get-CimInstance Win32_OperatingSystem; [ordered]@{ totalKb = [double]$o.TotalVisibleMemorySize; freeKb = [double]$o.FreePhysicalMemory; bootTime = $o.LastBootUpTime.ToString('o') } }
Try-Get 'ping' { $p = Test-Connection -ComputerName 1.1.1.1 -Count 3 -ErrorAction Stop; [ordered]@{ ms = [math]::Round(($p | Measure-Object ResponseTime -Average).Average) } }
Try-Get 'dns' { $null = Resolve-DnsName -Name 'www.microsoft.com' -Type A -DnsOnly -ErrorAction Stop; $true }
Try-Get 'adapters' { @(Get-NetAdapter -Physical | Where-Object Status -eq 'Up' | ForEach-Object { [ordered]@{ name = $_.Name; speed = "$($_.LinkSpeed)"; kind = "$($_.MediaType)" } }) }
Try-Get 'firewall' { @(Get-NetFirewallProfile | ForEach-Object { [ordered]@{ name = "$($_.Name)"; on = [bool]$_.Enabled } }) }
Try-Get 'defender' { $d = Get-MpComputerStatus; [ordered]@{ antivirus = [bool]$d.AntivirusEnabled; realtime = [bool]$d.RealTimeProtectionEnabled; signatureAgeDays = [int]$d.AntivirusSignatureAge; lastQuickScanDays = [int]$d.QuickScanAge } }
Try-Get 'threats' { $since = (Get-Date).AddDays(-30); @(Get-MpThreatDetection | Where-Object { $_.InitialDetectionTime -gt $since }).Count }
Try-Get 'rebootPending' { (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') -or (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') }
Try-Get 'lastUpdateDays' { $h = Get-HotFix | Where-Object InstalledOn | Sort-Object InstalledOn -Descending | Select-Object -First 1; [int]((Get-Date) - $h.InstalledOn).TotalDays }
Try-Get 'startup' { @(Get-CimInstance Win32_StartupCommand | ForEach-Object { "$($_.Name)" }) }
Try-Get 'uncleanShutdowns' { @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; Id = 41, 6008; StartTime = (Get-Date).AddDays(-30) } -ErrorAction SilentlyContinue).Count }
Try-Get 'crashes' {
  $e = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = 'Application Error'; Id = 1000; StartTime = (Get-Date).AddDays(-7) } -ErrorAction SilentlyContinue)
  $top = $e | ForEach-Object { "$($_.Properties[0].Value)" } | Group-Object | Sort-Object Count -Descending | Select-Object -First 3 | ForEach-Object { [ordered]@{ app = $_.Name; count = $_.Count } }
  [ordered]@{ count = $e.Count; top = @($top) }
}
Try-Get 'diskErrors' { @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'disk', 'Ntfs'; Level = 1, 2; StartTime = (Get-Date).AddDays(-30) } -ErrorAction SilentlyContinue).Count }
Try-Get 'battery' { $b = Get-CimInstance Win32_Battery; if ($b) { [ordered]@{ percent = [int]$b.EstimatedChargeRemaining } } else { $false } }

$out | ConvertTo-Json -Depth 5 -Compress
`

function gather() {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
      { timeout: 60000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        try {
          resolve(JSON.parse(String(stdout).trim().split(/\r?\n/).pop()))
        } catch {
          resolve(null)
        }
      },
    )
  })
}

const gb = (bytes) => Math.round(bytes / 1024 ** 3)
const list = (v) => (Array.isArray(v) ? v : v == null ? [] : [v])

/** A check nobody could read. */
const unknown = (id, title, why = 'Windows would not report this without administrator rights.') => ({
  id,
  title,
  status: 'unavailable',
  summary: why,
  detail: '',
})

/**
 * Facts in, checks out. Pure, so the rules can be tested without a PC.
 * status: ok | warn | bad | unavailable.
 */
export function judge(f) {
  const checks = []
  const add = (id, title, status, summary, detail = '') => checks.push({ id, title, status, summary, detail })

  // Disk space
  const disks = list(f.disks).filter((d) => d.size > 0)
  if (!disks.length) checks.push(unknown('space', 'Disk space'))
  else {
    const worst = Math.min(...disks.map((d) => d.free / d.size))
    add(
      'space',
      'Disk space',
      worst < 0.05 ? 'bad' : worst < 0.15 ? 'warn' : 'ok',
      worst < 0.05 ? 'A drive is almost full.' : worst < 0.15 ? 'A drive is running low on space.' : 'Free space is healthy.',
      disks.map((d) => `${d.name} ${gb(d.free)} GB free of ${gb(d.size)} GB (${Math.round((100 * d.free) / d.size)}% free)`).join(' · '),
    )
  }

  // Drive health and type
  const drives = list(f.drives)
  if (!drives.length) checks.push(unknown('health', 'Drive health'))
  else {
    const sick = drives.filter((d) => d.health && d.health !== 'Healthy')
    add(
      'health',
      'Drive health',
      sick.length ? 'bad' : 'ok',
      sick.length ? 'A drive is reporting problems. Back up what matters.' : 'Every drive reports healthy.',
      drives.map((d) => `${d.name}: ${d.health || 'unknown'}`).join(' · '),
    )
    const hdd = drives.some((d) => /hdd/i.test(d.media))
    add(
      'media',
      'Storage type',
      'ok',
      hdd ? 'There is a hard disk here; Windows and apps start faster from an SSD.' : 'Storage type checked.',
      drives.map((d) => `${d.name} (${d.media && d.media !== 'Unspecified' ? d.media : 'type not reported'}, ${gb(d.size)} GB)`).join(' · '),
    )
  }
  if (f.diskErrors != null && f.diskErrors > 0) {
    add('diskerrors', 'Disk errors', f.diskErrors > 5 ? 'bad' : 'warn', `Windows logged ${f.diskErrors} disk or file-system error${f.diskErrors === 1 ? '' : 's'} in the last 30 days.`)
  }

  // Memory and uptime
  if (!f.memory) checks.push(unknown('memory', 'Memory'))
  else {
    const used = 1 - f.memory.freeKb / f.memory.totalKb
    add(
      'memory',
      'Memory',
      used > 0.92 ? 'warn' : 'ok',
      used > 0.92 ? 'Memory is nearly full; closing a few programs would help.' : 'Memory use is fine.',
      `${Math.round(used * 100)}% of ${(f.memory.totalKb / 1024 / 1024).toFixed(1)} GB in use`,
    )
    const days = (Date.now() - Date.parse(f.memory.bootTime)) / 86400000
    if (Number.isFinite(days)) {
      add('uptime', 'Time since restart', days > 14 ? 'warn' : 'ok', days > 14 ? 'It has been a long time since a restart.' : 'Restarted recently enough.', `${days < 1 ? 'Less than a day' : `${Math.floor(days)} day${Math.floor(days) === 1 ? '' : 's'}`} since the last restart`)
    }
  }

  // Network
  if (f.ping == null && f.dns == null) add('network', 'Network', 'bad', 'The internet could not be reached.', 'No reply from 1.1.1.1 and no DNS answer.')
  else {
    const slow = f.ping && f.ping.ms > 150
    const adapters = list(f.adapters).map((a) => `${a.name} at ${a.speed}`).join(' · ')
    add(
      'network',
      'Network',
      f.ping == null || f.dns == null || slow ? 'warn' : 'ok',
      f.dns == null ? 'Connected, but names are not resolving (DNS).' : f.ping == null ? 'Names resolve, but the test ping got no reply.' : slow ? 'Connected, but the connection is slow to respond.' : 'The connection is working.',
      [f.ping ? `Ping ${f.ping.ms} ms` : '', adapters].filter(Boolean).join(' · '),
    )
  }

  // Firewall
  const fw = list(f.firewall)
  if (!fw.length) checks.push(unknown('firewall', 'Firewall'))
  else {
    const off = fw.filter((p) => !p.on).map((p) => p.name)
    add('firewall', 'Firewall', off.length ? 'bad' : 'ok', off.length ? `Windows Firewall is off for: ${off.join(', ')}.` : 'Windows Firewall is on for all profiles.')
  }

  // Antivirus
  if (!f.defender) checks.push(unknown('defender', 'Antivirus', 'Microsoft Defender did not answer; another antivirus may be in charge.'))
  else {
    const d = f.defender
    const stale = d.signatureAgeDays > 7
    add(
      'defender',
      'Antivirus',
      !d.antivirus || !d.realtime ? 'bad' : stale ? 'warn' : 'ok',
      !d.antivirus || !d.realtime ? 'Virus protection is switched off.' : stale ? 'Virus protection is on, but its definitions are out of date.' : 'Virus protection is on and up to date.',
      `Definitions ${d.signatureAgeDays} day${d.signatureAgeDays === 1 ? '' : 's'} old`,
    )
  }
  if (f.threats != null) {
    add('threats', 'Threat history', f.threats > 0 ? 'warn' : 'ok', f.threats > 0 ? `Defender dealt with ${f.threats} threat${f.threats === 1 ? '' : 's'} in the last 30 days.` : 'No threats found in the last 30 days.')
  }

  // Updates
  if (f.rebootPending == null && f.lastUpdateDays == null) checks.push(unknown('updates', 'Windows Update'))
  else {
    const old = f.lastUpdateDays != null && f.lastUpdateDays > 60
    add(
      'updates',
      'Windows Update',
      f.rebootPending || old ? 'warn' : 'ok',
      f.rebootPending ? 'Updates are waiting on a restart.' : old ? 'No update has been installed for a while.' : 'No updates are waiting on a restart.',
      f.lastUpdateDays != null ? `Last update installed ${f.lastUpdateDays} day${f.lastUpdateDays === 1 ? '' : 's'} ago` : '',
    )
  }

  // Start-up programs
  if (f.startup == null) checks.push(unknown('startup', 'Start-up programs'))
  else {
    const names = list(f.startup)
    add(
      'startup',
      'Start-up programs',
      names.length > 12 ? 'warn' : 'ok',
      `${names.length} program${names.length === 1 ? '' : 's'} launch at sign-in${names.length > 12 ? ', which slows starting up.' : ', which is reasonable.'}`,
      names.slice(0, 10).join(', ') + (names.length > 10 ? `, and ${names.length - 10} more` : ''),
    )
  }

  // Stability
  if (f.uncleanShutdowns == null) checks.push(unknown('shutdowns', 'Unclean shutdowns', 'The system event log could not be read.'))
  else {
    add(
      'shutdowns',
      'Unclean shutdowns',
      f.uncleanShutdowns > 3 ? 'warn' : 'ok',
      f.uncleanShutdowns > 0
        ? `${f.uncleanShutdowns} unclean shutdown${f.uncleanShutdowns === 1 ? '' : 's'} in the last 30 days${f.uncleanShutdowns > 3 ? ', suggesting power loss or hard resets.' : '.'}`
        : 'No unclean shutdowns in the last 30 days.',
    )
  }
  if (!f.crashes) checks.push(unknown('crashes', 'Application crashes', 'The application event log could not be read.'))
  else {
    const top = list(f.crashes.top)
    add(
      'crashes',
      'Application crashes',
      f.crashes.count > 10 ? 'warn' : 'ok',
      f.crashes.count ? `${f.crashes.count} application crash${f.crashes.count === 1 ? '' : 'es'} in the last 7 days.` : 'No application crashes in the last 7 days.',
      top.map((t) => `${t.app} ×${t.count}`).join(' · '),
    )
  }

  // Temperature
  if (f.thermal == null) checks.push(unknown('thermal', 'Temperature', 'LibreHardwareMonitor is not running, so the temperature sensors cannot be read.'))
  else add('thermal', 'Temperature', f.thermal > 90 ? 'bad' : f.thermal > 80 ? 'warn' : 'ok', f.thermal > 80 ? 'The processor is running hot.' : 'Temperature is normal.', `Processor ${Math.round(f.thermal)}°C` + (f.gpuThermal != null ? ` · graphics ${Math.round(f.gpuThermal)}°C` : ''))

  if (f.battery && f.battery.percent != null) add('battery', 'Battery', f.battery.percent < 15 ? 'warn' : 'ok', `Battery at ${f.battery.percent}%.`)

  return checks
}

const RANK = { bad: 0, warn: 1, unavailable: 2, ok: 3 }

/** Run the whole diagnosis. Returns { at, checks, counts, headline } or null off Windows. */
export async function diagnose() {
  if (!WIN) return null
  const [facts, temp] = await Promise.all([gather(), temperatures().catch(() => null)])
  // The real sensors, from LibreHardwareMonitor (see system.mjs). Windows' own
  // thermal zone is a fixed placeholder on this AMD board, so it is not asked.
  if (facts) {
    facts.thermal = temp?.cpu ?? null
    facts.gpuThermal = temp?.gpu ?? null
  }
  if (!facts) return null
  const checks = judge(facts).sort((a, b) => RANK[a.status] - RANK[b.status])
  const counts = { ok: 0, warn: 0, bad: 0, unavailable: 0 }
  for (const c of checks) counts[c.status]++
  const headline =
    counts.bad > 0
      ? `${counts.bad} problem${counts.bad === 1 ? '' : 's'} need${counts.bad === 1 ? 's' : ''} attention`
      : counts.warn > 0
        ? `Healthy, with ${counts.warn} thing${counts.warn === 1 ? '' : 's'} to look at`
        : 'All clear'
  return { at: Date.now(), checks, counts, headline }
}

/** The same report as a few lines for the model. */
export function reportText(report) {
  const lines = [`Diagnosis: ${report.headline}. ${report.counts.ok} fine, ${report.counts.warn} to look at, ${report.counts.bad} problems, ${report.counts.unavailable} unavailable.`]
  for (const c of report.checks) {
    if (c.status === 'ok') continue
    lines.push(`- [${c.status}] ${c.title}: ${c.summary}${c.detail ? ` (${c.detail})` : ''}`)
  }
  const fine = report.checks.filter((c) => c.status === 'ok').map((c) => c.title)
  if (fine.length) lines.push(`Fine: ${fine.join(', ')}.`)
  return lines.join('\n')
}
