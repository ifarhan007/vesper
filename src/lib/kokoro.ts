/**
 * Neural speech, entirely in the browser.
 *
 * `speechSynthesis` is limited to whatever voices the operating system ships,
 * and on macOS the British male option is Daniel — a compact concatenative
 * voice from over a decade ago. It is the honest ceiling of the built-in API
 * and it sounds like a satnav.
 *
 * Kokoro is an 82M-parameter TTS model that runs on WebGPU via ONNX. No cloud,
 * no API key, nothing leaves the machine — but it sounds like a person. It
 * carries four British male voices, which is what this project actually wants.
 *
 * The cost is a one-time ~330MB model download, cached by the browser
 * afterwards. It's fetched during the boot sequence, he speaks with the system
 * voice until it is ready, and anything that goes wrong falls back to that.
 */

import { BRIDGE_HTTP_URL, KOKORO_DEVICE, KOKORO_VOICE } from '../config'

/** True once the voice is loaded and has spoken its first word. */
let model = false
let loading: Promise<boolean> | null = null
let failed = false

/** 0..1 while the model downloads, for the boot readout. */
let progress = 0
export const loadProgress = () => progress
export const isReady = () => model
export const isUnavailable = () => failed

/** Exposed for diagnosis — the console warning alone is easy to miss. */
export let lastError = ''

/**
 * British male voices, in the order they suit the character. George is the
 * closest to a measured RP baritone; Fable is warmer, Lewis lower, Daniel
 * brighter.
 */
export const VOICES = ['bm_george', 'bm_fable', 'bm_lewis', 'bm_daniel'] as const

/**
 * A voice id the model doesn't carry throws inside generate(), once per
 * sentence, for the life of the page — and a typo in an env var is the likeliest
 * way to get there. Check it once at module load and fall back audibly in the
 * console instead.
 */
function resolveVoice(): string {
  if ((VOICES as readonly string[]).includes(KOKORO_VOICE)) return KOKORO_VOICE
  console.warn(
    `[vesper] VITE_KOKORO_VOICE="${KOKORO_VOICE}" is not one of ${VOICES.join(', ')} — using ${VOICES[0]}.`,
  )
  return VOICES[0]
}

const voice = resolveVoice()

/**
 * Generation failures latch after this many in a row. One is worth retrying —
 * a WebGPU device can be lost and recovered — but a run of them means the
 * engine is not going to work on this machine, and it is better to drop to the
 * system voice for good than to alternate between the two mid-conversation.
 */
const MAX_FAILURES = 3
let failures = 0

/**
 * The voice runs in a worker of its own (see kokoro.worker.ts). This side
 * just posts sentences and waits for samples.
 */
let worker: Worker | null = null
let voices: string[] = []
let nextId = 1
const pending = new Map<number, (s: Samples | null) => void>()

/**
 * Full precision, always, unless VITE_KOKORO_DTYPE says otherwise.
 *
 * The half-precision model is half the download and a little faster, and for
 * one day it was chosen automatically wherever the graphics card advertised
 * `shader-f16`. On a Radeon Vega 8 it then generated audio of exactly the
 * right length made entirely of NaN: he "spoke" every sentence in silence.
 * The card claiming the feature says nothing about the model surviving it.
 * The worker also checks every result now, so an engine that produces
 * nothing audible fails loudly and the system voice takes over.
 */
function pickDtype(): 'fp16' | 'fp32' {
  return String(import.meta.env.VITE_KOKORO_DTYPE ?? '') === 'fp16' ? 'fp16' : 'fp32'
}

/**
 * Where George runs: 'cpu' is the bridge, on the processor (bridge/voice.mjs);
 * anything else is this page's worker, on the graphics card. The Radeon Vega 8
 * computes the model wrongly (speech comes out as hiss), so that machine sets
 * VITE_KOKORO_DEVICE=cpu.
 */
const ON_BRIDGE = KOKORO_DEVICE === 'cpu'

/** Wait for the bridge's voice to finish loading: the first time, a download of a few hundred MB. */
async function loadOnBridge(): Promise<boolean> {
  for (let i = 0; i < 900; i++) {
    try {
      const res = await fetch(`${BRIDGE_HTTP_URL}/voice/status`, { cache: 'no-store' })
      const s = (await res.json()) as { ready: boolean; loading: boolean; error: string }
      if (s.ready) return true
      if (s.error) {
        lastError = s.error
        return false
      }
      progress = Math.min(0.95, progress + 0.01)
    } catch {
      /* the bridge is still starting */
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  lastError = 'the voice did not load within fifteen minutes'
  return false
}

async function speakOnBridge(text: string): Promise<Samples | null> {
  try {
    const res = await fetch(`${BRIDGE_HTTP_URL}/voice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, voice, speed: 0.95 }),
    })
    if (!res.ok) {
      noteFailure(await res.text())
      return null
    }
    const rate = Number(res.headers.get('x-sample-rate')) || 24000
    return { audio: new Float32Array(await res.arrayBuffer()), rate }
  } catch (err) {
    noteFailure(String((err as Error)?.message ?? err))
    return null
  }
}

export async function load(): Promise<boolean> {
  if (model) return true
  if (failed) return false
  if (loading) return loading

  if (ON_BRIDGE) {
    loading = loadOnBridge().then((ok) => {
      loading = null
      if (ok) {
        progress = 1
        model = true
        voices = [...VOICES]
      } else {
        console.warn('[vesper] George is unavailable on the processor, using the system voice:', lastError)
        failed = true
      }
      return ok
    })
    return loading
  }

  loading = (async () => {
    // Without the graphics card the voice runs on the processor, and measured
    // on a Ryzen 3 that is six times slower than speech — ten seconds to say
    // "Yes, sir?". No voice is better than that one; keep the system voice.
    if (!('gpu' in navigator)) {
      lastError = 'this browser has no WebGPU, so the neural voice would be too slow'
      failed = true
      return false
    }
    try {
      const dtype = pickDtype()
      worker = new Worker(new URL('./kokoro.worker.ts', import.meta.url), { type: 'module' })
      const ready = new Promise<boolean>((resolve) => {
        worker!.onmessage = (e: MessageEvent) => {
          const m = e.data as {
            type: string
            value?: number
            voices?: string[]
            error?: string
            id?: number
            audio?: Float32Array
            rate?: number
          }
          if (m.type === 'progress') progress = m.value ?? progress
          else if (m.type === 'ready') {
            voices = m.voices ?? []
            resolve(true)
          } else if (m.type === 'failed') {
            lastError = m.error ?? 'the voice did not load'
            resolve(false)
          } else if (m.type === 'audio' || m.type === 'error') {
            const done = pending.get(m.id!)
            pending.delete(m.id!)
            if (m.type === 'audio') done?.({ audio: m.audio!, rate: m.rate! })
            else {
              noteFailure(m.error ?? 'unknown')
              done?.(null)
            }
          }
        }
        worker!.onerror = (e) => {
          lastError = e.message || 'the voice worker stopped'
          resolve(false)
        }
      })
      worker.postMessage({
        type: 'load',
        voice,
        dtype,
        // The speech engine's own runtime, served from here. Left alone it is
        // fetched from a CDN, which this page's security policy blocks. The
        // launchers copy the matching files out of node_modules into public/ort;
        // in development the dev server serves them from the package itself.
        wasmPaths: import.meta.env.DEV ? '/node_modules/onnxruntime-web/dist/' : '/ort/',
      })
      if (!(await ready)) throw new Error(lastError)
      progress = 1
      model = true
      return true
    } catch (err) {
      console.warn('[vesper] kokoro unavailable, using the system voice:', err)
      lastError = String((err as Error)?.message ?? err)
      failed = true
      worker?.terminate()
      worker = null
      return false
    } finally {
      loading = null
    }
  })()

  return loading
}

/** The samples of one generated sentence. */
export type Samples = { audio: Float32Array; rate: number }

function noteFailure(error: string) {
  // Surfaced rather than swallowed: a silent null here just looks like the
  // voice quietly reverting to the system one with no explanation.
  console.error('[vesper] kokoro generation failed:', error)
  lastError = error
  failures++
  if (failures >= MAX_FAILURES) {
    // Nothing else sets this on the generation path, so without it tts.ts
    // keeps routing every sentence here and every sentence keeps failing.
    failed = true
    console.warn(`[vesper] kokoro failed ${failures} times running — the system voice from here on.`)
  }
}

/**
 * Synthesise one sentence as raw samples. Returns null if the model isn't
 * usable.
 *
 * Raw rather than a WAV file: the speaker plays these straight into the
 * shared AudioContext, which skips encoding a WAV, decoding it again and
 * spinning up an <audio> element for every sentence — each of those cost a
 * little silence between sentences, and together they were audible.
 */
export async function speak(text: string): Promise<Samples | null> {
  if (!(await load())) return null
  if (ON_BRIDGE) {
    const out = await speakOnBridge(text)
    if (out) failures = 0
    return out
  }
  if (!worker) return null
  const id = nextId++
  const out = await new Promise<Samples | null>((resolve) => {
    pending.set(id, resolve)
    // Slightly under natural pace — the character is never hurried, and the
    // steadiness is most of the characterisation.
    worker!.postMessage({ type: 'speak', id, text, speed: 0.95 })
  })
  if (out) failures = 0
  return out
}

/** Voice ids this build of the model actually carries. */
export async function availableVoices(): Promise<string[]> {
  return (await load()) ? voices : []
}
