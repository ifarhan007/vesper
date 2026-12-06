/**
 * Write THIRD_PARTY_NOTICES.txt: the licence of every open-source package
 * that ships inside Vesper, whether it runs on its own (the bridge's
 * packages) or was bundled into the interface (React, three.js…), plus the
 * parts that are not npm packages — Node.js, the music, the voice model.
 *
 * Most of these licences (MIT, Apache 2.0, BSD) ask for exactly this: that
 * their notice travels with the software. Run before building the installer:
 *
 *   node installer/notices.mjs
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

/** Every package reachable from the app's runtime dependencies. */
function walk(name, from, seen) {
  // Node's own resolution: the nearest node_modules up from the dependent.
  let dir = from
  let found = null
  for (;;) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) {
      found = candidate
      break
    }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  if (!found || seen.has(found)) return
  seen.add(found)
  const meta = JSON.parse(readFileSync(join(found, 'package.json'), 'utf8'))
  for (const dep of Object.keys({ ...meta.dependencies, ...meta.optionalDependencies })) walk(dep, found, seen)
}

const seen = new Set()
for (const dep of Object.keys(pkg.dependencies)) walk(dep, ROOT, seen)

function licenceText(dir) {
  const files = readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)/i.test(f))
  return files.map((f) => readFileSync(join(dir, f), 'utf8').trim()).join('\n\n')
}

/**
 * The standard text, for packages that name their licence but ship no file
 * with it. These licences ask for their text to travel with the software, so
 * "see package.json" is not enough.
 */
const APACHE = readFileSync(join(ROOT, 'node_modules', 'kokoro-js', 'LICENSE'), 'utf8').trim()
function standardText(licence, meta) {
  const who = (typeof meta.author === 'string' ? meta.author : meta.author?.name) || `the ${meta.name} authors`
  if (/^MIT$/i.test(licence)) {
    return `MIT License

Copyright (c) ${who}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`
  }
  if (/^ISC$/i.test(licence)) {
    return `ISC License

Copyright (c) ${who}

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.`
  }
  if (/^Apache-2\.0$/i.test(licence)) return `Copyright ${who}\n\n${APACHE}`
  return ''
}

const entries = [...seen]
  .map((dir) => {
    const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    const licence = typeof meta.license === 'string' ? meta.license : meta.license?.type ?? 'see text'
    return { name: meta.name, version: meta.version, licence, text: licenceText(dir) || standardText(licence, meta) }
  })
  // One entry per package and version, however many copies node_modules has.
  .filter((e, i, all) => all.findIndex((o) => o.name === e.name && o.version === e.version) === i)
  .sort((a, b) => a.name.localeCompare(b.name))

const line = '='.repeat(78)
const parts = [
  'VESPER — THIRD-PARTY NOTICES',
  '',
  'Vesper includes or downloads the following software and media. Each is the',
  'property of its authors and is used under the licence shown.',
  '',
  line,
  'Node.js — the runtime Vesper ships with',
  'License: MIT, with bundled components under their own licences.',
  'Copyright Node.js contributors. All rights reserved.',
  'Full text: https://github.com/nodejs/node/blob/main/LICENSE',
  '',
  line,
  '"Mechanolith" by Kevin MacLeod (incompetech.com)',
  'Licensed under Creative Commons: By Attribution 4.0',
  'http://creativecommons.org/licenses/by/4.0/',
  '',
  line,
  'Kokoro-82M (the "George" voice), by hexgrad — downloaded on first use from',
  'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX',
  'License: Apache License 2.0 — https://www.apache.org/licenses/LICENSE-2.0',
  '',
  line,
  'Weather data, when asked for, from Open-Meteo (https://open-meteo.com),',
  'licensed under Creative Commons Attribution 4.0 (https://creativecommons.org/licenses/by/4.0/).',
  '',
  line,
  'Vesper is derived from "jarvis" by Aditya Dewaskar (MIT):',
  'https://github.com/adewaskar/jarvis — see LICENSE.',
  '',
]
// Two parts carry copyleft licences inside packages that are labelled
// otherwise, so they are named here explicitly, with where to get their
// source, and their full licence texts close the file.
const libvips = (() => {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'node_modules', '@img', 'sharp-win32-x64', 'versions.json'), 'utf8'))
  } catch {
    return {}
  }
})()
parts.push(
  line,
  'eSpeak NG — the pronunciation engine inside the "phonemizer" package, used by',
  'the George voice to turn text into speech sounds.',
  'License: GNU General Public License v3.0 or later (full text at the end of this file).',
  'Copyright (C) 2005-2024 Reece H. Dunn, Jonathan Duddington and the eSpeak NG contributors.',
  'Source code: https://github.com/espeak-ng/espeak-ng',
  'As built into phonemizer 1.2.1: https://github.com/xenova/phonemizer',
  '',
  line,
  `libvips${libvips.vips ? ` ${libvips.vips}` : ''} and the libraries built with it — inside "@img/sharp-win32-x64",`,
  'loaded by the voice library. Shipped as unmodified dynamic libraries, which',
  'may be replaced with any compatible build.',
  'License: GNU Lesser General Public License v3.0 or later (full text at the end of',
  'this file), with the bundled libraries under their own licences.',
  'Source code: https://github.com/libvips/libvips and https://github.com/lovell/sharp-libvips',
  '',
)
for (const e of entries) {
  parts.push(line, `${e.name} ${e.version}`, `License: ${e.licence}`, '', e.text || '(No licence file in the package; see its package.json.)', '')
}
for (const [title, file] of [
  ['GNU GENERAL PUBLIC LICENSE, VERSION 3 (for eSpeak NG)', 'GPL-3.0.txt'],
  ['GNU LESSER GENERAL PUBLIC LICENSE, VERSION 3 (for libvips)', 'LGPL-3.0.txt'],
]) {
  parts.push(line, title, '', readFileSync(join(ROOT, 'installer', 'licenses', file), 'utf8').trim(), '')
}

writeFileSync(join(ROOT, 'THIRD_PARTY_NOTICES.txt'), parts.join('\n'), 'utf8')

const missing = entries.filter((e) => !e.text).map((e) => `${e.name}@${e.version} (${e.licence})`)
const kinds = {}
for (const e of entries) kinds[e.licence] = (kinds[e.licence] ?? 0) + 1
console.log(`${entries.length} packages written to THIRD_PARTY_NOTICES.txt`)
console.log('licences:', JSON.stringify(kinds))
if (missing.length) console.log(`no licence file (${missing.length}):`, missing.join(', '))
