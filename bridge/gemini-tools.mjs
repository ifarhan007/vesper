/**
 * The built-in tools, for the Gemini engine.
 *
 * With Claude, files, the shell and the web come from Claude Code itself
 * (Read, Write, Edit, Glob, Grep, Bash, WebFetch, WebSearch). Gemini has no
 * such thing, so these are written here — and every one of them is checked by
 * the same policy, under the same name, as its Claude counterpart: the same
 * folders allowed, the same credential files refused, the same rule that
 * nothing changes unless writes were switched on. See policy.mjs.
 */

import { execFile } from 'node:child_process'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { checkToolUse, fetchTargetProblem } from './policy.mjs'

const MAX_READ = 200_000
const MAX_OUT = 30_000
const clip = (s, max = MAX_OUT) => (s.length > max ? `${s.slice(0, max)}\n… (cut short: ${s.length - max} more characters)` : s)

/** Each tool: what Gemini is told, which policy name guards it, and the code. */
const TOOLS = [
  {
    name: 'read_file',
    guard: 'Read',
    path: 'file_path',
    write: false,
    description: 'Read a text file on this PC. Give an absolute path, or one inside the workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The file to read.' },
        start_line: { type: 'integer', description: 'First line to read (1-based). Optional.' },
        line_count: { type: 'integer', description: 'How many lines. Optional; default all, up to 200 KB.' },
      },
      required: ['path'],
    },
    async run({ path, start_line, line_count }, { cwd }) {
      const file = resolve(cwd, path)
      const info = await stat(file)
      if (!info.isFile()) return fail(`${path} is not a file.`)
      const buf = await readFile(file)
      if (buf.subarray(0, 8000).includes(0)) return fail(`${basename(file)} is not a text file.`)
      let text = buf.toString('utf8')
      if (start_line || line_count) {
        const lines = text.split(/\r?\n/)
        const from = Math.max(1, Number(start_line) || 1)
        const count = Math.max(1, Number(line_count) || lines.length)
        text = lines.slice(from - 1, from - 1 + count).join('\n')
      }
      return ok(clip(text, MAX_READ))
    },
  },
  {
    name: 'list_folder',
    guard: 'Glob',
    path: 'path',
    write: false,
    description: 'List what is in a folder on this PC: files with their sizes, and sub-folders.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'The folder.' } },
      required: ['path'],
    },
    async run({ path }, { cwd }) {
      const dir = resolve(cwd, path)
      const entries = await readdir(dir, { withFileTypes: true })
      const rows = await Promise.all(
        entries.slice(0, 500).map(async (e) => {
          if (e.isDirectory()) return `[folder] ${e.name}`
          const size = await stat(join(dir, e.name)).then((s) => s.size).catch(() => null)
          return `${e.name}${size == null ? '' : `  (${size} bytes)`}`
        }),
      )
      const more = entries.length > 500 ? `\n… and ${entries.length - 500} more` : ''
      return ok(rows.join('\n') + more || 'The folder is empty.')
    },
  },
  {
    name: 'find_files',
    guard: 'Glob',
    path: 'folder',
    write: false,
    description: 'Find files under a folder whose names contain some text (or match a pattern like *.pdf).',
    parameters: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'Where to look, including all sub-folders.' },
        name: { type: 'string', description: 'Part of the file name, or a pattern with * and ?.' },
      },
      required: ['folder', 'name'],
    },
    async run({ folder, name }, { cwd }) {
      const root = resolve(cwd, folder)
      const want = String(name)
      const re = /[*?]/.test(want)
        ? new RegExp(`^${want.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i')
        : null
      const found = []
      await walk(root, 6, (full, entry) => {
        if (re ? re.test(entry.name) : entry.name.toLowerCase().includes(want.toLowerCase())) found.push(full)
        return found.length < 200
      })
      return ok(found.join('\n') || 'Nothing matches.')
    },
  },
  {
    name: 'search_in_files',
    guard: 'Grep',
    path: 'folder',
    write: false,
    description: 'Search inside the text files under a folder for some words, and list the matching lines.',
    parameters: {
      type: 'object',
      properties: {
        folder: { type: 'string' },
        text: { type: 'string', description: 'The words to look for (not case-sensitive).' },
      },
      required: ['folder', 'text'],
    },
    async run({ folder, text }, { cwd }) {
      const root = resolve(cwd, folder)
      const needle = String(text).toLowerCase()
      const hits = []
      await walk(root, 6, async (full, entry) => {
        if (!entry.isFile()) return true
        const info = await stat(full).catch(() => null)
        if (!info || info.size > 1_000_000) return true
        const buf = await readFile(full).catch(() => null)
        if (!buf || buf.subarray(0, 8000).includes(0)) return true
        buf.toString('utf8').split(/\r?\n/).forEach((line, i) => {
          if (hits.length < 100 && line.toLowerCase().includes(needle)) hits.push(`${full}:${i + 1}: ${line.trim().slice(0, 200)}`)
        })
        return hits.length < 100
      })
      return ok(hits.join('\n') || 'No matches.')
    },
  },
  {
    name: 'write_file',
    guard: 'Write',
    path: 'file_path',
    write: true,
    description: 'Create a text file, or replace one entirely, with the given content.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
    async run({ path, content }, { cwd }) {
      const file = resolve(cwd, path)
      await writeFile(file, String(content), 'utf8')
      return ok(`Saved ${file}.`)
    },
  },
  {
    name: 'edit_file',
    guard: 'Edit',
    path: 'file_path',
    write: true,
    description: 'Change part of a text file: replace one exact piece of text with another. The old text must appear exactly once.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        old_text: { type: 'string', description: 'The exact text to replace, unique in the file.' },
        new_text: { type: 'string' },
      },
      required: ['path', 'old_text', 'new_text'],
    },
    async run({ path, old_text, new_text }, { cwd }) {
      const file = resolve(cwd, path)
      const text = await readFile(file, 'utf8')
      const count = text.split(String(old_text)).length - 1
      if (count === 0) return fail('That text is not in the file.')
      if (count > 1) return fail(`That text appears ${count} times; include more of it so it is unique.`)
      await writeFile(file, text.replace(String(old_text), () => String(new_text)), 'utf8')
      return ok(`Changed ${file}.`)
    },
  },
  {
    name: 'run_command',
    guard: 'Bash',
    path: null,
    write: true,
    description:
      'Run a Windows PowerShell command on this PC and get what it printed. Use it for anything the other ' +
      'tools cannot do. It runs with the user\'s own rights, never as administrator.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The PowerShell to run.' },
        timeout_seconds: { type: 'integer', description: 'Give up after this long; default 120, at most 600.' },
      },
      required: ['command'],
    },
    run({ command, timeout_seconds }, { cwd }) {
      const timeout = Math.max(5, Math.min(600, Number(timeout_seconds) || 120)) * 1000
      return new Promise((done) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', String(command)],
          { cwd, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
          (err, stdout, stderr) => {
            const out = [String(stdout ?? '').trim(), String(stderr ?? '').trim()].filter(Boolean).join('\n')
            if (err?.killed) return done(fail(`It was still running after ${timeout / 1000} seconds and was stopped.\n${clip(out)}`))
            if (err) return done(fail(clip(out || err.message)))
            done(ok(clip(out) || 'Done. It printed nothing.'))
          },
        )
      })
    },
  },
  {
    name: 'web_fetch',
    guard: 'WebFetch',
    path: null,
    write: false,
    description: 'Fetch a web page and get its text.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'An http or https address.' } },
      required: ['url'],
    },
    async run({ url }) {
      const problem = await fetchTargetProblem(url)
      if (problem) return fail(`That address cannot be fetched (${problem}).`)
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20000) })
      if (!res.ok) return fail(`The page answered with an error (${res.status}).`)
      const type = res.headers.get('content-type') ?? ''
      const body = await res.text()
      const text = /html/i.test(type) ? htmlToText(body) : body
      return ok(clip(text, 40_000))
    },
  },
]

/** Walk a folder tree, depth-limited, until `visit` returns false. */
async function walk(dir, depth, visit) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return true
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (!(await visit(full, entry))) return false
    if (entry.isDirectory() && depth > 0 && !/^(node_modules|\.git|\$recycle\.bin|windows)$/i.test(entry.name)) {
      if (!(await walk(full, depth - 1, visit))) return false
    }
  }
  return true
}

function htmlToText(html) {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim()
}

const ok = (text) => ({ isError: false, text })
const fail = (text) => ({ isError: true, text })

/**
 * The tools Gemini may be offered: the reading ones always, the ones that
 * change things only with writes on — the same split as builtinTools().
 */
export function geminiBuiltins({ allowWrites }) {
  return TOOLS.filter((t) => allowWrites || !t.write)
}

/**
 * Run one, after the policy has had its say. Returns { isError, text }.
 * `name` here is the policy name Claude's equivalent goes by, so the screen's
 * tool badge reads the same whichever engine is thinking.
 */
export async function runBuiltin(tool, args, { allowWrites, cwd, roots }) {
  const input = { ...(args ?? {}) }
  if (tool.path) input[tool.path] = args?.[tool.path === 'file_path' ? 'path' : tool.path]
  if (tool.guard === 'WebFetch') input.url = args?.url
  if (tool.guard === 'Bash') input.command = args?.command
  const verdict = checkToolUse(tool.guard, input, { allowWrites, cwd, roots })
  if (!verdict.allow) return fail(verdict.reason)
  try {
    return await tool.run(args ?? {}, { cwd })
  } catch (err) {
    const code = err?.code
    if (code === 'ENOENT') return fail('That file or folder does not exist.')
    if (code === 'EACCES' || code === 'EPERM') return fail('Windows will not let this account open that.')
    return fail(String(err?.message ?? err).slice(0, 500))
  }
}
