/**
 * Reminders and timers.
 *
 * "Remind me at five to submit the assignment", "set a twenty-minute timer".
 * They are kept in a file on this machine (vesper-reminders.local, beside the
 * project, ignored by git) and watched by the bridge, not the page — so one
 * goes off whether or not his window is open, as long as VESPER is running
 * (in the tray counts). When it does:
 *
 *   - Windows shows a notification, with a sound, wherever you are;
 *   - every screen that is connected — the dashboard, the phone app — is told,
 *     and says it aloud.
 *
 * A reminder that fell due while VESPER was not running goes off the next
 * time he starts, marked as late, rather than vanishing.
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

// In the person's own data folder when installed (VESPER_DATA); beside the
// project when run from source.
const FILE = resolve(process.env.VESPER_DATA || resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'vesper-reminders.local')
const MAX = 100
/** Furthest ahead a reminder may be set: a year. */
const HORIZON = 366 * 24 * 3600 * 1000

let items = []
let writing = Promise.resolve()

try {
  const parsed = JSON.parse(await readFile(FILE, 'utf8'))
  if (Array.isArray(parsed)) items = parsed.filter((r) => r && r.id && r.text && Number.isFinite(Date.parse(r.due)))
} catch {
  /* none yet */
}

function save() {
  const snapshot = JSON.stringify(items, null, 2)
  writing = writing
    .then(async () => {
      await writeFile(`${FILE}.tmp`, snapshot, 'utf8')
      await rename(`${FILE}.tmp`, FILE)
    })
    .catch((err) => console.warn('[vesper] reminders could not be saved:', err?.message ?? err))
  return writing
}

/* ------------------------------------------------------------------ time */

const two = (n) => String(n).padStart(2, '0')

/** "Fri 14 Nov 2026, 17:05" — what the model is told the time is. */
export function localStamp(d = new Date()) {
  const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
  return `${day}, ${two(d.getHours())}:${two(d.getMinutes())}`
}

/** "today at 17:00", "tomorrow at 09:30", "Mon 17 Nov at 08:00". */
function spoken(due) {
  const d = new Date(due)
  const now = new Date()
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86400000)
  if (days === 0) return `today at ${time}`
  if (days === 1) return `tomorrow at ${time}`
  return `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} at ${time}`
}

function until(due) {
  const mins = Math.round((Date.parse(due) - Date.now()) / 60000)
  if (mins < 1) return 'in under a minute'
  if (mins < 60) return `in ${mins} minute${mins === 1 ? '' : 's'}`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  if (h < 48) return `in ${h} hour${h === 1 ? '' : 's'}${m ? ` ${m} minute${m === 1 ? '' : 's'}` : ''}`
  return `in ${Math.round(h / 24)} days`
}

/**
 * When, from what the model passed: either minutes from now, or a local date
 * and time written "YYYY-MM-DD HH:MM". Local, because that is what the person
 * said; the stamp on every message tells the model what "now" is.
 */
export function resolveDue({ in_minutes, at }) {
  if (in_minutes != null) {
    const m = Number(in_minutes)
    if (!Number.isFinite(m) || m <= 0) return { error: 'The number of minutes has to be more than zero.' }
    return { due: new Date(Date.now() + m * 60000) }
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(String(at ?? '').trim())
  if (!match) return { error: 'Give either in_minutes, or at as "YYYY-MM-DD HH:MM" in local time.' }
  const [, y, mo, d, h, mi] = match.map(Number)
  const due = new Date(y, mo - 1, d, h, mi)
  if (due.getMonth() !== mo - 1 || due.getDate() !== d || h > 23 || mi > 59) return { error: 'That date or time does not exist.' }
  return { due }
}

/* --------------------------------------------------------------- actions */

export function addReminder({ text, in_minutes, at, kind = 'reminder' }) {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
  if (!words) return { ok: false, message: 'A reminder needs something to remind them of.' }
  const { due, error } = resolveDue({ in_minutes, at })
  if (error) return { ok: false, message: error }
  if (due.getTime() <= Date.now()) return { ok: false, message: `That time has already passed (it is ${localStamp()} now).` }
  if (due.getTime() - Date.now() > HORIZON) return { ok: false, message: 'That is more than a year away.' }
  if (items.length >= MAX) return { ok: false, message: `There are already ${MAX} reminders. Cancel some first.` }
  const entry = { id: randomBytes(3).toString('hex'), text: words, kind, due: due.toISOString(), set: new Date().toISOString() }
  items.push(entry)
  void save()
  return { ok: true, message: `Set [${entry.id}] for ${spoken(entry.due)}, ${until(entry.due)}.` }
}

export function listReminders() {
  return [...items]
    .sort((a, b) => Date.parse(a.due) - Date.parse(b.due))
    .map((r) => `[${r.id}] ${r.kind === 'timer' ? 'Timer' : 'Reminder'}: ${r.text} — ${spoken(r.due)} (${until(r.due)})`)
}

export function cancelReminder(id) {
  const key = String(id ?? '').replace(/[[\]\s]/g, '')
  const before = items.length
  items = items.filter((r) => r.id !== key)
  if (items.length === before) return { ok: false, message: `No reminder has the id "${id}".` }
  void save()
  return { ok: true, message: 'Cancelled.' }
}

/* ----------------------------------------------------------------- alerts */

/** Sends to every connected screen. Set by the bridge. */
let broadcast = () => 0

/**
 * A Windows notification, through the system's own notification service.
 * The title and text go in as data to a script we wrote — XML-escaped and
 * passed through the environment, never pasted into the command.
 */
function notify(title, body) {
  if (process.platform !== 'win32') return
  const esc = (s) => String(s).replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`)
  const script = `
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml("<toast scenario='reminder'><visual><binding template='ToastGeneric'><text>$env:JT</text><text>$env:JB</text></binding></visual><actions><action content='Dismiss' arguments='dismiss' activationType='system'/></actions><audio src='ms-winsoundevent:Notification.Reminder'/></toast>")
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
`
  execFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 15000, env: { ...process.env, JT: esc(title), JB: esc(body) } },
    () => {},
  )
}

function fire(r) {
  const late = Date.now() - Date.parse(r.due) > 2 * 60000
  const what = r.kind === 'timer' ? 'Timer' : 'Reminder'
  const body = late ? `${r.text} (this was due ${spoken(r.due)})` : r.text
  console.log(`[vesper] ${what.toLowerCase()} due: ${r.text}`)
  notify(`VESPER — ${what}`, body)
  const spokenLine =
    r.kind === 'timer'
      ? `Your ${r.text.toLowerCase() === 'timer' ? '' : `${r.text} `}timer is done.`.replace(/\s+/g, ' ')
      : `A reminder${late ? ', a little late' : ''}: ${r.text}`
  broadcast({ type: 'remind', kind: r.kind, text: r.text, say: spokenLine })
}

function check() {
  const now = Date.now()
  const due = items.filter((r) => Date.parse(r.due) <= now)
  if (!due.length) return
  items = items.filter((r) => Date.parse(r.due) > now)
  void save()
  for (const r of due) fire(r)
}

/**
 * Start watching. Checked every ten seconds against the clock rather than one
 * long timer per reminder: a timer set for tomorrow does not survive the
 * computer sleeping in between, a glance at the clock does.
 */
export function startReminders(send) {
  broadcast = send
  // Give the screens a moment to connect before anything overdue goes off.
  setTimeout(check, 8000)
  setInterval(check, 10000).unref?.()
}

/* ------------------------------------------------------------------ tools */

const reply = (r) => ({ isError: !r.ok, content: [{ type: 'text', text: r.message }] })

export function remindersServer() {
  return createSdkMcpServer({
    name: 'vesper_reminders',
    version: '1.0.0',
    instructions: 'Reminders and timers that go off later, even if the window is closed.',
    alwaysLoad: true,
    tools: [
      tool(
        'set_reminder',
        'Remind the user of something at a time. Give EITHER in_minutes (from now) OR at, a ' +
          'local date and time "YYYY-MM-DD HH:MM" worked out from the [Now: …] stamp on their ' +
          'message. It shows a Windows notification and is said aloud when due.',
        {
          text: z.string().describe('What to remind them of, short, e.g. "submit the assignment".'),
          in_minutes: z.number().optional(),
          at: z.string().optional().describe('Local time, "YYYY-MM-DD HH:MM", 24-hour.'),
        },
        async (a) => reply(addReminder({ text: a.text, in_minutes: a.in_minutes, at: a.at })),
      ),
      tool(
        'set_timer',
        'Start a countdown timer. It goes off with a notification and is said aloud.',
        {
          minutes: z.number().describe('Length in minutes; 0.5 is thirty seconds.'),
          label: z.string().optional().describe('What it is for, e.g. "pasta". Optional.'),
        },
        async (a) => reply(addReminder({ text: a.label?.trim() || 'Timer', in_minutes: a.minutes, kind: 'timer' })),
      ),
      tool('list_reminders', 'Every reminder and timer still to go off, soonest first.', {}, async () => ({
        content: [{ type: 'text', text: listReminders().join('\n') || 'Nothing is set.' }],
      })),
      tool(
        'cancel_reminder',
        'Cancel a reminder or timer by its id (the letters in brackets from list_reminders).',
        { id: z.string() },
        async (a) => reply(cancelReminder(a.id)),
      ),
    ],
  })
}
