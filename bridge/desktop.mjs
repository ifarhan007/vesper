/**
 * Hands and eyes on the desktop: VESPER working an application the way a
 * person would — looking at its window, clicking, typing, pressing keys.
 *
 * The named actions in pc.mjs open and close things. This is for everything
 * in between: "skip this song", "make that text bold", "fill in this form",
 * in a program that has no other way in. He looks at a picture of the window,
 * decides where to act, acts, and is shown the window again.
 *
 * It is the most powerful thing here and the easiest to get wrong, so:
 *
 *   - Off unless VESPER_DESKTOP=1 (and PC control is on).
 *   - He can never work his own dashboard. Input is refused whenever the
 *     VESPER window is the one in front — which is where the administrator
 *     approval box lives, so he cannot press Approve for himself. Input is
 *     also refused outright while an approval is waiting.
 *   - Windows' own administrator prompt, and programs running as
 *     administrator, do not accept input from an ordinary program at all.
 *     That is Windows' rule and nothing here tries to get round it.
 *
 * One long-lived PowerShell helper does the work, so the pieces of Windows it
 * needs are loaded once rather than on every click. Nothing the model writes
 * is ever run as a command: it is sent to the helper as data — coordinates,
 * key codes, text to type — in JSON, over a pipe.
 *
 * Windows only.
 */

import { spawn } from 'node:child_process'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { PC_CONTROL, approvalPending, listWindows, matchWindows } from './pc.mjs'

const WIN = process.platform === 'win32'
export const DESKTOP = WIN && PC_CONTROL && process.env.VESPER_DESKTOP === '1'

/* ----------------------------------------------------------------- helper */

const HELPER = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Drawing;
using System.Drawing.Imaging;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;

public static class JD {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }

  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int size);

  public static void Init() { SetProcessDPIAware(); }

  public static string Screen() { return GetSystemMetrics(0) + "," + GetSystemMetrics(1); }

  public static string Front() {
    IntPtr h = GetForegroundWindow();
    var t = new StringBuilder(512);
    GetWindowText(h, t, 512);
    return h.ToInt64() + "|" + t.ToString();
  }

  static RECT Bounds(IntPtr h) {
    RECT r;
    // The visible frame, without the invisible resize border Windows 10 adds.
    if (DwmGetWindowAttribute(h, 9, out r, 16) != 0) GetWindowRect(h, out r);
    return r;
  }

  public static string Focus(long handle) {
    IntPtr h = new IntPtr(handle);
    if (!IsWindow(h)) return "";
    if (IsIconic(h)) ShowWindowAsync(h, 9);
    // Windows only lets a program bring a window forward if it has just
    // received input. A tap of Alt counts, and does nothing else.
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    SetForegroundWindow(h);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    Thread.Sleep(350);
    RECT r = Bounds(h);
    return r.L + "," + r.T + "," + (r.R - r.L) + "," + (r.B - r.T);
  }

  public static string Capture(int x, int y, int w, int h, int max) {
    int sw = GetSystemMetrics(0), sh = GetSystemMetrics(1);
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { h += y; y = 0; }
    if (x + w > sw) w = sw - x;
    if (y + h > sh) h = sh - y;
    if (w < 8 || h < 8) throw new Exception("that window is not on the main screen");
    double scale = Math.Min(1.0, (double)max / Math.Max(w, h));
    int ow = Math.Max(1, (int)Math.Round(w * scale)), oh = Math.Max(1, (int)Math.Round(h * scale));
    using (var full = new Bitmap(w, h, PixelFormat.Format24bppRgb))
    using (var g = Graphics.FromImage(full)) {
      g.CopyFromScreen(x, y, 0, 0, new Size(w, h));
      using (var small = new Bitmap(ow, oh, PixelFormat.Format24bppRgb))
      using (var g2 = Graphics.FromImage(small)) {
        g2.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g2.DrawImage(full, 0, 0, ow, oh);
        using (var ms = new MemoryStream()) {
          ImageCodecInfo jpeg = null;
          foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") jpeg = c;
          var p = new EncoderParameters(1);
          p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 72L);
          small.Save(ms, jpeg, p);
          return x + "," + y + "," + w + "," + h + "," + ow + "," + oh + "|" + Convert.ToBase64String(ms.ToArray());
        }
      }
    }
  }

  public static void Click(int x, int y, string button, int count) {
    SetCursorPos(x, y);
    Thread.Sleep(60);
    uint down = button == "right" ? 0x0008u : button == "middle" ? 0x0020u : 0x0002u;
    uint up = button == "right" ? 0x0010u : button == "middle" ? 0x0040u : 0x0004u;
    for (int i = 0; i < count; i++) {
      mouse_event(down, 0, 0, 0, UIntPtr.Zero);
      Thread.Sleep(30);
      mouse_event(up, 0, 0, 0, UIntPtr.Zero);
      Thread.Sleep(70);
    }
  }

  public static void Drag(int x1, int y1, int x2, int y2) {
    SetCursorPos(x1, y1);
    Thread.Sleep(80);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    for (int i = 1; i <= 12; i++) {
      SetCursorPos(x1 + (x2 - x1) * i / 12, y1 + (y2 - y1) * i / 12);
      Thread.Sleep(18);
    }
    Thread.Sleep(80);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
  }

  public static void Scroll(int x, int y, int notches) {
    SetCursorPos(x, y);
    Thread.Sleep(60);
    int step = notches > 0 ? 120 : -120;
    for (int i = 0; i < Math.Abs(notches); i++) {
      mouse_event(0x0800, 0, 0, step, UIntPtr.Zero);
      Thread.Sleep(25);
    }
  }

  static void Key(ushort vk, ushort scan, uint flags) {
    var input = new INPUT[1];
    input[0].type = 1;
    input[0].u.ki.vk = vk;
    input[0].u.ki.scan = scan;
    input[0].u.ki.flags = flags;
    SendInput(1, input, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Type(string text) {
    foreach (char c in text) {
      if (c == '\\r') continue;
      if (c == '\\n') { Key(0x0D, 0, 0); Key(0x0D, 0, 2); }
      else if (c == '\\t') { Key(0x09, 0, 0); Key(0x09, 0, 2); }
      else { Key(0, c, 4); Key(0, c, 6); }
      Thread.Sleep(6);
    }
  }

  // Each entry is a virtual-key code; add 1000 for an "extended" key.
  public static void Keys(int[] codes) {
    for (int i = 0; i < codes.Length; i++) { Key((ushort)(codes[i] % 1000), 0, codes[i] >= 1000 ? 1u : 0u); Thread.Sleep(25); }
    for (int i = codes.Length - 1; i >= 0; i--) { Key((ushort)(codes[i] % 1000), 0, codes[i] >= 1000 ? 3u : 2u); Thread.Sleep(25); }
  }
}
"@
[JD]::Init()
[Console]::Out.WriteLine('{"ready":true}')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $id = 0
  try {
    $m = $line | ConvertFrom-Json
    $id = $m.id
    $r = switch ($m.op) {
      'screen' { [JD]::Screen() }
      'front' { [JD]::Front() }
      'focus' { [JD]::Focus([long]$m.h) }
      'capture' { [JD]::Capture([int]$m.x, [int]$m.y, [int]$m.w, [int]$m.h, [int]$m.max) }
      'click' { [JD]::Click([int]$m.x, [int]$m.y, [string]$m.button, [int]$m.count); '' }
      'drag' { [JD]::Drag([int]$m.x1, [int]$m.y1, [int]$m.x2, [int]$m.y2); '' }
      'scroll' { [JD]::Scroll([int]$m.x, [int]$m.y, [int]$m.n); '' }
      'type' { [JD]::Type([string]$m.text); '' }
      'keys' { [JD]::Keys([int[]]@($m.codes)); '' }
      default { throw 'unknown operation' }
    }
    $o = @{ id = $id; ok = $true; r = [string]$r }
  } catch {
    $o = @{ id = $id; ok = $false; error = [string]$_.Exception.Message }
  }
  [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress))
}
`

let helper = null
let seq = 0
const waiting = new Map()

function startHelper() {
  if (helper) return helper.ready
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NoLogo', '-EncodedCommand', Buffer.from(HELPER, 'utf16le').toString('base64')],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
  )
  let buffer = ''
  let markReady
  const ready = new Promise((resolve) => (markReady = resolve))
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (msg.ready) {
        markReady(true)
        continue
      }
      const slot = waiting.get(msg.id)
      if (!slot) continue
      waiting.delete(msg.id)
      clearTimeout(slot.timer)
      if (msg.ok) slot.resolve(msg.r ?? '')
      else slot.reject(new Error(msg.error || 'the desktop helper failed'))
    }
  })
  const gone = () => {
    if (helper?.child === child) helper = null
    markReady(false)
    for (const [, slot] of waiting) {
      clearTimeout(slot.timer)
      slot.reject(new Error('the desktop helper stopped'))
    }
    waiting.clear()
  }
  child.once('exit', gone)
  child.once('error', gone)
  helper = { child, ready }
  return ready
}

/** Non-ASCII goes over the pipe as \\u escapes, so no code page can mangle it. */
const ascii = (json) => json.replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

async function call(op, args = {}, timeoutMs = 15000) {
  if (!(await startHelper()) || !helper) throw new Error('the desktop helper could not start')
  const id = ++seq
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id)
      reject(new Error('the desktop did not respond in time'))
    }, timeoutMs)
    waiting.set(id, { resolve, reject, timer })
    helper.child.stdin.write(`${ascii(JSON.stringify({ id, op, ...args }))}\n`)
  })
}

export function stopDesktop() {
  helper?.child.kill()
  helper = null
}

/* ------------------------------------------------------------------- view */

/** Longest side of the picture he is shown. Sharp enough to read a toolbar. */
const VIEW_MAX = 1400

/**
 * What the last picture showed: where on the real screen it came from and how
 * much it was shrunk. A click is given in the picture's own pixels and turned
 * back into a place on the screen with this — and refused if there has been no
 * picture, because a click with nothing to aim at is a guess.
 */
let view = null

const isSelf = (title) => /^VESPER/i.test(title)

async function look(windowName) {
  let region
  let label
  if (windowName) {
    const hit = matchWindows(await listWindows(), windowName)[0]
    if (!hit) throw new Error(`no open window matches "${String(windowName).slice(0, 60)}"`)
    if (hit.self) throw new Error('that is your own dashboard, which you may not operate')
    const rect = await call('focus', { h: hit.handle })
    if (!rect) throw new Error('that window has gone')
    const [x, y, w, h] = rect.split(',').map(Number)
    region = { x, y, w, h }
    label = hit.title
  } else {
    const [w, h] = (await call('screen')).split(',').map(Number)
    region = { x: 0, y: 0, w, h }
    label = 'the whole screen'
  }
  const out = await call('capture', { ...region, max: VIEW_MAX }, 20000)
  const bar = out.indexOf('|')
  const [x, y, w, h, iw, ih] = out.slice(0, bar).split(',').map(Number)
  view = { x, y, w, h, iw, ih, window: windowName || null }
  return { label, iw, ih, data: out.slice(bar + 1) }
}

/** A point in the last picture, as a point on the real screen. */
function toScreen(px, py) {
  if (!view) throw new Error('look at the screen first, so there is something to aim at')
  const x = Number(px)
  const y = Number(py)
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > view.iw || y > view.ih) {
    throw new Error(`that point is outside the picture, which is ${view.iw} by ${view.ih}`)
  }
  return { x: Math.round(view.x + (x * view.w) / view.iw), y: Math.round(view.y + (y * view.h) / view.ih) }
}

/**
 * The check before any input. His own dashboard is never to be operated — it
 * is where approvals are given — and nothing is touched while one is waiting.
 */
async function guard() {
  if (approvalPending()) throw new Error('an administrator approval is waiting for the user; nothing may be pressed until they answer')
  const front = await call('front')
  if (isSelf(front.slice(front.indexOf('|') + 1))) {
    throw new Error('your own dashboard is in front, and you may not operate it. Look at the application by name first.')
  }
}

/** For the test suite and for checking the helper by hand. */
export const internals = { look, call, toScreen, guard }

/* ------------------------------------------------------------------- keys */

const VK = {
  ctrl: 0x11, control: 0x11, alt: 0x12, shift: 0x10, win: 0x5b, windows: 0x5b,
  enter: 0x0d, return: 0x0d, tab: 0x09, esc: 0x1b, escape: 0x1b, space: 0x20, backspace: 0x08,
  delete: 1000 + 0x2e, del: 1000 + 0x2e, insert: 1000 + 0x2d,
  up: 1000 + 0x26, down: 1000 + 0x28, left: 1000 + 0x25, right: 1000 + 0x27,
  home: 1000 + 0x24, end: 1000 + 0x23, pageup: 1000 + 0x21, pagedown: 1000 + 0x22,
  playpause: 0xb3, nexttrack: 0xb0, prevtrack: 0xb1, volumeup: 0xaf, volumedown: 0xae, mute: 0xad,
  '-': 0xbd, '=': 0xbb, ',': 0xbc, '.': 0xbe, '/': 0xbf, ';': 0xba, "'": 0xde, '[': 0xdb, ']': 0xdd, '\\': 0xdc, '`': 0xc0,
}

/** "ctrl+shift+s" -> key codes, held in order. null if any part is unknown. */
export function parseKeys(combo) {
  const parts = String(combo ?? '').toLowerCase().replace(/\s+/g, '').split('+')
  if (parts.length > 4 || parts.some((p) => !p)) return null
  const codes = []
  for (const p of parts) {
    if (VK[p] !== undefined) codes.push(VK[p])
    else if (/^[a-z0-9]$/.test(p)) codes.push(p.toUpperCase().charCodeAt(0))
    else if (/^f([1-9]|1[0-2])$/.test(p)) codes.push(0x6f + Number(p.slice(1)))
    else return null
  }
  return codes
}

/* ------------------------------------------------------------------ tools */

const fail = (message) => ({ isError: true, content: [{ type: 'text', text: message }] })

/** Every action answers with the window as it now looks, so he can see what
 *  his press did without spending another step asking. */
async function shown(note, settleMs = 550) {
  await new Promise((r) => setTimeout(r, settleMs))
  try {
    const pic = await look(view?.window ?? undefined)
    return {
      content: [
        { type: 'text', text: `${note} This is ${pic.label} now, ${pic.iw} by ${pic.ih}:` },
        { type: 'image', data: pic.data, mimeType: 'image/jpeg' },
      ],
    }
  } catch (err) {
    return { content: [{ type: 'text', text: `${note} (It could not be shown afterwards: ${err.message}.)` }] }
  }
}

const act = (fn) => async (args) => {
  try {
    return await fn(args)
  } catch (err) {
    return fail(`Not done: ${err?.message ?? err}.`)
  }
}

const POINT = {
  x: z.number().describe('Pixels from the left edge of the most recent picture.'),
  y: z.number().describe('Pixels from the top edge of the most recent picture.'),
}

export function desktopServer() {
  return createSdkMcpServer({
    name: 'vesper_desktop',
    version: '1.0.0',
    instructions:
      "Operate any application on the user's screen by looking at it and using the mouse " +
      'and keyboard, for things the other tools cannot do.',
    alwaysLoad: true,
    tools: [
      tool(
        'screen_look',
        'Bring an application to the front and get a picture of its window, so you can see ' +
          'what is on it. ALWAYS do this before clicking or typing, and name the window. ' +
          'Coordinates you give to the other screen tools are pixels in the picture this returns. ' +
          'With no window named, it shows the whole screen as it is.',
        { window: z.string().optional().describe('The program or window to look at, e.g. "spotify", "chrome", "word".') },
        act(async (a) => {
          const pic = await look(a.window)
          return {
            content: [
              { type: 'text', text: `${pic.label}, ${pic.iw} by ${pic.ih} pixels:` },
              { type: 'image', data: pic.data, mimeType: 'image/jpeg' },
            ],
          }
        }),
      ),
      tool(
        'screen_click',
        'Click at a point in the most recent picture. Aim at the middle of the button or field.',
        { ...POINT, button: z.enum(['left', 'right', 'middle']).optional(), double: z.boolean().optional() },
        act(async (a) => {
          const p = toScreen(a.x, a.y)
          await guard()
          await call('click', { ...p, button: a.button ?? 'left', count: a.double ? 2 : 1 })
          return shown('Clicked.')
        }),
      ),
      tool(
        'screen_type',
        'Type text into whatever has the keyboard focus, exactly as written. Click the field ' +
          'first. NEVER use this for passwords, card numbers or security codes.',
        { text: z.string().max(4000) },
        act(async (a) => {
          if (!view) throw new Error('look at the screen first')
          await guard()
          await call('type', { text: a.text }, 60000)
          return shown('Typed.')
        }),
      ),
      tool(
        'screen_key',
        'Press a key or a combination, e.g. "enter", "ctrl+s", "alt+f4", "ctrl+shift+t", "f5", ' +
          '"down", "playpause". Up to four keys joined with +.',
        { keys: z.string(), times: z.number().optional().describe('Press it this many times; default 1, at most 30.') },
        act(async (a) => {
          const codes = parseKeys(a.keys)
          if (!codes) throw new Error(`"${String(a.keys).slice(0, 40)}" is not a key combination I know`)
          if (!view) throw new Error('look at the screen first')
          const times = Math.max(1, Math.min(30, Math.round(Number(a.times) || 1)))
          for (let i = 0; i < times; i++) {
            await guard()
            await call('keys', { codes })
          }
          return shown('Pressed.')
        }),
      ),
      tool(
        'screen_scroll',
        'Turn the mouse wheel over a point in the most recent picture. Positive scrolls down.',
        { ...POINT, amount: z.number().describe('Notches of the wheel; 3 is about a third of a page.') },
        act(async (a) => {
          const p = toScreen(a.x, a.y)
          await guard()
          const n = Math.max(-30, Math.min(30, Math.round(Number(a.amount) || 3)))
          await call('scroll', { ...p, n: -n })
          return shown('Scrolled.', 400)
        }),
      ),
      tool(
        'screen_drag',
        'Press at one point in the most recent picture, move to another, and release.',
        { from_x: z.number(), from_y: z.number(), to_x: z.number(), to_y: z.number() },
        act(async (a) => {
          const from = toScreen(a.from_x, a.from_y)
          const to = toScreen(a.to_x, a.to_y)
          await guard()
          await call('drag', { x1: from.x, y1: from.y, x2: to.x, y2: to.y })
          return shown('Dragged.')
        }),
      ),
    ],
  })
}
