/**
 * The neural voice, on its own thread.
 *
 * Generation is hundreds of small graphics-card steps, each started from
 * JavaScript. On the page's main thread those starts queue behind everything
 * else the page does every frame — the 3D reactor, its glow, the dashboard —
 * and on an integrated graphics chip that was the difference between
 * generating faster than he speaks and slower: measured on a Ryzen 3 3200G,
 * 0.75 s per second of speech on an empty page against 1.0-1.3 s with the
 * dashboard running. Slower than speech means gaps mid-answer, which is the
 * stutter. Here the voice has a thread to itself.
 *
 * Messages in:  { type: 'load', voice, dtype, wasmPaths } then { type: 'speak', id, text, speed }
 * Messages out: { type: 'progress', value }, { type: 'ready', voices }, { type: 'failed', error },
 *               { type: 'audio', id, audio, rate } | { type: 'error', id, error }
 */

type Tts = {
  generate: (text: string, opts: { voice: string; speed?: number }) => Promise<{ audio: Float32Array; sampling_rate: number }>
  voices?: Record<string, unknown>
}

let tts: Tts | null = null
let voice = 'bm_george'

const post = (msg: unknown, transfer: Transferable[] = []) =>
  (self as unknown as { postMessage: (m: unknown, t: Transferable[]) => void }).postMessage(msg, transfer)

/**
 * Whether these samples are sound at all.
 *
 * A model can run to completion and hand back the right number of samples
 * with nothing in them: all NaN (half precision overflowing on some cards) or
 * all zero. Played, that is silence with no error anywhere, and from outside
 * it looks exactly like speech.
 *
 * It also repairs the audio in place. The full-precision model is sound but
 * not clean: measured here, a sentence carries a handful of samples (2 in
 * 80,000; 22 in 160,000) with absurd values, up to 370,000 where speech stays
 * under 1. The old WAV path clipped those into inaudible ticks without anyone
 * noticing. Each is replaced with the sample before it; a result where they
 * are more than a sliver of the whole is a broken run and is refused.
 */
function audible(audio: Float32Array): boolean {
  let peak = 0
  let wild = 0
  for (let i = 0; i < audio.length; i++) {
    const v = audio[i]
    if (Number.isNaN(v)) return false
    const a = v < 0 ? -v : v
    if (a > 1.5) {
      wild++
      audio[i] = i ? audio[i - 1] : 0
    } else if (a > peak) peak = a
  }
  return peak > 0.001 && wild <= audio.length / 200
}

/** One generation at a time, in arrival order: the model runs on one session. */
let chain: Promise<unknown> = Promise.resolve()

self.onmessage = (e: MessageEvent) => {
  const msg = e.data as
    | { type: 'load'; voice: string; dtype: 'fp32' | 'fp16'; wasmPaths: string }
    | { type: 'speak'; id: number; text: string; speed: number }

  if (msg.type === 'load') {
    voice = msg.voice
    void (async () => {
      try {
        // In a build, the engine is the authors' own browser file, served as
        // is from /kokoro/ (see vendorRuntimes in scripts/face.mjs): bundled
        // into this worker its pronunciation tables come out empty.
        const { KokoroTTS, env } = (
          import.meta.env.DEV
            ? await import('kokoro-js')
            : await import(/* @vite-ignore */ `${self.location.origin}/kokoro/kokoro.web.js`)
        ) as typeof import('kokoro-js')
        ;(env as { wasmPaths?: string }).wasmPaths = msg.wasmPaths
        tts = (await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
          dtype: msg.dtype,
          device: 'webgpu',
          progress_callback: (p: unknown) => {
            const pct = (p as { progress?: number })?.progress
            if (typeof pct === 'number') post({ type: 'progress', value: pct / 100 })
          },
        })) as unknown as Tts
        // The first generation compiles the graphics-card programs. Paid now,
        // during boot, rather than as a long silence before his first answer.
        // It is also the proof that this model makes sound on this card.
        const first = await tts.generate('Ready.', { voice, speed: 1 })
        if (!audible(first.audio)) {
          tts = null
          throw new Error(`the ${msg.dtype} voice model produced no sound on this graphics card`)
        }
        post({ type: 'ready', voices: Object.keys(tts.voices ?? {}) })
      } catch (err) {
        post({ type: 'failed', error: String((err as Error)?.message ?? err) })
      }
    })()
    return
  }

  if (msg.type === 'speak') {
    chain = chain.then(async () => {
      if (!tts) {
        post({ type: 'error', id: msg.id, error: 'not loaded' })
        return
      }
      try {
        const out = await tts.generate(msg.text, { voice, speed: msg.speed })
        // Handed over, not copied.
        const audio = out.audio
        if (!audible(audio)) {
          post({ type: 'error', id: msg.id, error: 'the voice generated no sound' })
          return
        }
        post({ type: 'audio', id: msg.id, audio, rate: out.sampling_rate }, [audio.buffer as ArrayBuffer])
      } catch (err) {
        post({ type: 'error', id: msg.id, error: String((err as Error)?.message ?? err) })
      }
    })
  }
}
