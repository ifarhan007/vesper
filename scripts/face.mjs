/**
 * The face, finished: the interface built once into dist/ and served as plain
 * files, instead of compiled on the fly by the development server.
 *
 * `npm start` keeps the development server, which recompiles as code changes
 * and is what you want while working on VESPER. The app uses this: it starts
 * faster, uses less memory, and has no file watcher to trip over anything.
 *
 * The build is redone only when something it is made from is newer than it —
 * the code, the page, the public files, the build settings, or .env.local,
 * whose VITE_ settings (your name, the voice) are written into the build.
 */

import { spawn } from 'node:child_process'
import { copyFileSync, cpSync, createReadStream, existsSync, mkdirSync, statSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import http from 'node:http'
import { extname, join, resolve, sep } from 'node:path'

/**
 * Copy the WebAssembly runtimes the page needs into public/, so they are
 * served from this machine rather than fetched from a CDN the page's security
 * policy refuses: MediaPipe for hand tracking, and onnxruntime for the Kokoro
 * voice. Exact bytes from node_modules, so the versions match what is
 * installed. Out of git (they are large build output) and copied again only
 * when missing.
 */
export function vendorRuntimes(say = () => {}) {
  // An installed copy already has them, inside its build.
  if (!existsSync('node_modules/onnxruntime-web') && !existsSync('node_modules/@mediapipe')) return
  if (existsSync('node_modules/@mediapipe/tasks-vision/wasm') && !existsSync('public/mediapipe/vision_wasm_internal.wasm')) {
    try {
      mkdirSync('public/mediapipe', { recursive: true })
      cpSync('node_modules/@mediapipe/tasks-vision/wasm', 'public/mediapipe', { recursive: true })
      say('copied the hand-tracking runtime into public/mediapipe')
    } catch (err) {
      say(`could not copy the hand-tracking runtime: ${err.message}`)
    }
  }
  const ort = 'node_modules/onnxruntime-web/dist'
  if (existsSync(`${ort}/ort-wasm-simd-threaded.jsep.wasm`) && !existsSync('public/ort/ort-wasm-simd-threaded.jsep.wasm')) {
    try {
      mkdirSync('public/ort', { recursive: true })
      for (const file of ['ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm']) {
        copyFileSync(`${ort}/${file}`, `public/ort/${file}`)
      }
      say('copied the voice runtime into public/ort')
    } catch (err) {
      say(`could not copy the voice runtime: ${err.message}`)
    }
  }
  // The voice engine itself, as its authors ship it for browsers. The voice
  // runs in a worker, and bundling the engine into that worker breaks its
  // pronunciation tables ("Invalid language identifier: en") the same way the
  // dev server's pre-bundler did; this copy is served untouched instead.
  const engine = 'node_modules/kokoro-js/dist/kokoro.web.js'
  const served = 'public/kokoro/kokoro.web.js'
  if (existsSync(engine) && (!existsSync(served) || statSync(served).size !== statSync(engine).size)) {
    try {
      mkdirSync('public/kokoro', { recursive: true })
      copyFileSync(engine, served)
      say('copied the voice engine into public/kokoro')
    } catch (err) {
      say(`could not copy the voice engine: ${err.message}`)
    }
  }
}

/** The newest modification time under a path, files and folders alike. */
async function newest(path) {
  let info
  try {
    info = await stat(path)
  } catch {
    return 0
  }
  if (!info.isDirectory()) return info.mtimeMs
  let latest = info.mtimeMs
  for (const entry of await readdir(path)) {
    latest = Math.max(latest, await newest(join(path, entry)))
  }
  return latest
}

const SOURCES = ['src', 'public', 'index.html', 'vite.config.ts', 'package.json', '.env.local']

/** Whether dist/ is missing or older than anything it is built from. */
export async function buildIsStale(root) {
  const built = await newest(join(root, 'dist', 'index.html'))
  // An installed copy has the build and no sources: nothing to rebuild from.
  if (!existsSync(join(root, 'src'))) return false
  if (!built) return true
  for (const source of SOURCES) {
    if ((await newest(join(root, source))) > built) return true
  }
  return false
}

/** Build the interface into dist/. Resolves true on success. */
export function buildFace(root, log) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--logLevel', 'warn'], {
      cwd: root,
      env: process.env,
      windowsHide: true,
    })
    child.stdout.on('data', (d) => log?.write(d))
    child.stderr.on('data', (d) => log?.write(d))
    child.once('error', () => done(false))
    child.once('exit', (code) => done(code === 0))
  })
}

export const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.apk': 'application/vnd.android.package-archive',
  '.onnx': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.data': 'application/octet-stream',
  '.tflite': 'application/octet-stream',
  '.task': 'application/octet-stream',
}

/**
 * Serve dist/ on this machine only. Both loopback addresses are bound, so
 * http://localhost works whichever one the browser tries first — and the
 * page's address is exactly what it was under the development server, which
 * keeps the bridge's origin check and the window's saved settings as they were.
 */
export function serveFace(root, port, extra) {
  const dist = resolve(root, 'dist')
  const handler = async (req, res) => {
    let path
    try {
      path = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname)
    } catch {
      res.writeHead(400)
      return res.end()
    }
    // The app's own routes — settings, the setup screen — come first.
    if (extra && (await extra(req, res, path))) return
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405)
      return res.end()
    }
    let file = resolve(dist, `.${path}`)
    if (file !== dist && !file.startsWith(dist + sep)) {
      res.writeHead(404)
      return res.end()
    }
    let info = await stat(file).catch(() => null)
    if (info?.isDirectory()) {
      file = join(file, 'index.html')
      info = await stat(file).catch(() => null)
    }
    // A path with no file behind it and no extension is a page address: the
    // app has one page, so it gets that page.
    if (!info && !extname(path)) {
      file = join(dist, 'index.html')
      info = await stat(file).catch(() => null)
    }
    if (!info) {
      res.writeHead(404)
      return res.end()
    }
    const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'
    res.writeHead(200, {
      'content-type': type,
      'content-length': info.size,
      // Built files carry a content hash in their names and never change;
      // the page itself is checked each time so a rebuild is picked up.
      'cache-control': file.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
      'x-content-type-options': 'nosniff',
    })
    if (req.method === 'HEAD') return res.end()
    createReadStream(file).on('error', () => res.destroy()).pipe(res)
  }

  const servers = []
  return Promise.all(
    ['127.0.0.1', '::1'].map(
      (host) =>
        new Promise((ok) => {
          const server = http.createServer((req, res) => {
            handler(req, res).catch(() => {
              if (!res.headersSent) res.writeHead(500)
              res.end()
            })
          })
          server.once('error', () => ok(false))
          server.listen(port, host, () => {
            servers.push(server)
            ok(true)
          })
        }),
    ),
  ).then((bound) => ({
    ok: bound.some(Boolean),
    close: () => servers.forEach((s) => s.close()),
  }))
}
