/**
 * Gather exactly what an installed Vesper needs into installer/stage, for
 * Inno Setup to package:
 *
 *   - the launcher, icon, licence and notices;
 *   - the bridge, the app scripts, the setup screen, the phone pages;
 *   - the finished interface (dist/), built beforehand;
 *   - Node.js itself, so the person needs nothing installed;
 *   - only the packages the bridge loads at run time, copied with every
 *     package they depend on from this project's node_modules — the same
 *     versions that were tested, and none of the build tools.
 *
 *   node installer/stage.mjs
 */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const STAGE = join(ROOT, 'installer', 'stage')
// kokoro-js is George, made on the processor by the bridge (bridge/voice.mjs).
const RUNTIME_PACKAGES = ['@anthropic-ai/claude-agent-sdk', 'ws', 'zod', 'kokoro-js']

rmSync(STAGE, { recursive: true, force: true })
mkdirSync(STAGE, { recursive: true })

const copy = (from, to = from) => {
  const src = join(ROOT, from)
  if (!existsSync(src)) throw new Error(`missing: ${from}`)
  cpSync(src, join(STAGE, to), { recursive: true })
}

for (const file of ['Vesper.exe', 'LICENSE', 'THIRD_PARTY_NOTICES.txt', 'bridge', 'setup', 'mobile', 'dist']) copy(file)
copy('app/vesper.ico', 'vesper.ico')
for (const script of ['app.mjs', 'face.mjs', 'settings.mjs']) copy(`scripts/${script}`)
if (existsSync(join(ROOT, 'Vesper.apk'))) copy('Vesper.apk')
else console.warn('note: Vesper.apk is not built, so the installer will not carry the phone app')

// The bridge is written as ES modules in .mjs files, so no package.json is
// needed to run it; one is written anyway so the folder says what it is.
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
writeFileSync(
  join(STAGE, 'package.json'),
  JSON.stringify({ name: 'vesper', version: pkg.version, private: true, type: 'module', license: 'MIT' }, null, 2),
)

// Node.js: the one that runs this script, which is the one Vesper was tested on.
mkdirSync(join(STAGE, 'runtime'), { recursive: true })
cpSync(process.execPath, join(STAGE, 'runtime', 'node.exe'))

// The run-time packages and everything they depend on, found the way Node
// itself finds them, and copied to the same relative places.
const seen = new Set()
function walk(name, from) {
  let dir = from
  for (;;) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) {
      if (seen.has(candidate)) return
      seen.add(candidate)
      const meta = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'))
      for (const dep of Object.keys({ ...meta.dependencies, ...meta.optionalDependencies })) walk(dep, candidate)
      return
    }
    const up = dirname(dir)
    if (up === dir || !up.startsWith(ROOT)) return // an optional package for another platform
    dir = up
  }
}
for (const name of RUNTIME_PACKAGES) walk(name, ROOT)
for (const dir of seen) cpSync(dir, join(STAGE, relative(ROOT, dir)), { recursive: true })

// The voice runtime ships builds for every platform; Vesper only runs on
// 64-bit Windows. The rest, and the debugging maps, are about 200 MB.
const ORT = join(STAGE, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v3')
for (const other of ['darwin', 'linux', join('win32', 'arm64')]) rmSync(join(ORT, other), { recursive: true, force: true })
const WEB = join(STAGE, 'node_modules', 'onnxruntime-web', 'dist')
if (existsSync(WEB)) for (const f of readdirSync(WEB)) if (f.endsWith('.map')) rmSync(join(WEB, f))

console.log(`staged ${seen.size} packages, Node ${process.version}, into ${relative(ROOT, STAGE)}`)
