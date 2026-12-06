/**
 * George, on the processor.
 *
 * The neural voice used to run in the page, on the graphics card. On this
 * machine's Radeon Vega 8 that computes it wrongly: the pauses land in the
 * right places but every word comes out as an even hiss, like a radio with no
 * signal. Measured against the same sentence made on the processor: a quarter
 * of the loudness, a fifth of the zero-crossing rate, and the envelope of the
 * syllables flattened out. Both precisions did it.
 *
 * Here it runs in the bridge on the native ONNX runtime, all processor cores,
 * full precision: clean speech at about the speed it is spoken (measured 0.86
 * to 1.02 s of work per second of audio on a Ryzen 3 3200G), which the page's
 * speaker already copes with by generating ahead and holding the start.
 *
 * The page asks for a sentence and gets back raw 32-bit float samples, which
 * is what it plays anyway: nothing is encoded or decoded on either side.
 */

import { join } from 'node:path'

const VOICES = ['bm_george', 'bm_fable', 'bm_lewis', 'bm_daniel']

let tts = null
let loading = null
let failure = ''
/** One sentence at a time: the model is one session, and order matters. */
let chain = Promise.resolve()

export const voiceStatus = () => ({ ready: tts !== null, loading: loading !== null && tts === null, error: failure })

/** Start loading the model. Safe to call again; it loads once. */
export function loadVoice() {
  if (tts || loading) return loading
  loading = (async () => {
    try {
      const { KokoroTTS, env } = await import('kokoro-js')
      // The model (a few hundred MB, downloaded once) is kept with Vesper's
      // data, so updating or reinstalling the program does not fetch it again.
      if (process.env.VESPER_DATA) env.cacheDir = join(process.env.VESPER_DATA, 'models')
      const model = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: 'fp32', device: 'cpu' })
      // The first sentence is the slow one; pay for it now.
      await model.generate('Ready.', { voice: 'bm_george', speed: 1 })
      tts = model
      console.log('[vesper] voice ready: George, on the processor')
    } catch (err) {
      failure = String(err?.message ?? err)
      console.warn(`[vesper] voice could not load on the processor: ${failure}`)
    }
  })()
  return loading
}

/**
 * Make one sentence. Resolves to { audio: Float32Array, rate } or null.
 *
 * Stray samples are repaired here, as the page's worker did: the model now and
 * then leaves a sample far outside [-1, 1], heard as a click.
 */
export function speakWithVoice(text, { voice = 'bm_george', speed = 0.95 } = {}) {
  const job = chain.then(async () => {
    if (!tts) return null
    const out = await tts.generate(String(text).slice(0, 600), {
      voice: VOICES.includes(voice) ? voice : 'bm_george',
      speed: Math.max(0.5, Math.min(1.5, Number(speed) || 0.95)),
    })
    const audio = out.audio
    let prev = 0
    for (let i = 0; i < audio.length; i++) {
      const v = audio[i]
      if (!Number.isFinite(v) || v > 1 || v < -1) audio[i] = prev
      else prev = v
    }
    return { audio, rate: out.sampling_rate }
  })
  chain = job.catch(() => {})
  return job
}
