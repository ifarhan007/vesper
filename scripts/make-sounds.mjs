/**
 * Vesper's start-up and background sounds, made from nothing but maths.
 *
 * The project this grew from shipped a start-up clip with a recorded voice
 * saying "I am JARVIS", and a background track of unknown origin. Neither
 * belongs in Vesper — one says the wrong name, and neither came with a licence
 * Vesper could pass on. These replace them: synthesised here, so they are
 * Vesper's own, under the same MIT licence as the code, and anyone can see
 * exactly how they were made. Vesper's spoken welcome, in the chosen voice,
 * comes after the start-up swell.
 *
 *   node scripts/make-sounds.mjs   (writes public/audio/boot-music.wav and ambient.wav)
 */

import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'audio')
const RATE = 22050
const TAU = Math.PI * 2

/** Deterministic noise, so the files come out the same every time. */
function noise(seed = 1) {
  let s = seed >>> 0
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return ((s >>> 0) / 4294967295) * 2 - 1
  }
}

function wav(samples, peak) {
  let max = 0
  for (const v of samples) max = Math.max(max, Math.abs(v))
  const gain = max ? peak / max : 1
  const data = Buffer.alloc(samples.length * 2)
  samples.forEach((v, i) => data.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * gain * 32767))), i * 2))
  const head = Buffer.alloc(44)
  head.write('RIFF', 0)
  head.writeUInt32LE(36 + data.length, 4)
  head.write('WAVEfmt ', 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20) // PCM
  head.writeUInt16LE(1, 22) // mono
  head.writeUInt32LE(RATE, 24)
  head.writeUInt32LE(RATE * 2, 28)
  head.writeUInt16LE(2, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36)
  head.writeUInt32LE(data.length, 40)
  return Buffer.concat([head, data])
}

const smooth = (x) => x * x * (3 - 2 * x)
const clamp01 = (x) => Math.max(0, Math.min(1, x))

/**
 * The start-up swell, timed to the start-up sequence: it gathers while the
 * rings assemble, lands with a soft low impact as the core lights (5.2 s),
 * then shimmers away.
 */
function boot() {
  const secs = 12
  const n = RATE * secs
  const out = new Float32Array(n)
  const rand = noise(7)
  // A suspended chord in A — open, neither happy nor sad: twilight.
  const chord = [110, 164.81, 220, 246.94, 329.63, 440, 493.88]
  const hit = 5.2
  let lp = 0
  for (let i = 0; i < n; i++) {
    const t = i / RATE
    // The pad: each note a pair of slightly detuned voices, brighter as it rises.
    const rise = t < hit ? Math.pow(t / hit, 2.2) : 1
    const after = t < hit ? 1 : Math.exp(-(t - hit) / 2.6)
    const bright = 0.15 + 0.85 * clamp01(t / hit)
    let pad = 0
    chord.forEach((f, k) => {
      const w = 1 / (1 + k * 0.35)
      pad += w * (Math.sin(TAU * f * t) + Math.sin(TAU * (f + 0.7 + k * 0.13) * t))
      pad += w * bright * 0.35 * Math.sin(TAU * f * 2 * t + k)
    })
    let v = pad * 0.12 * rise * after

    // A breath of filtered noise rising into the impact.
    const n0 = rand()
    lp += (n0 - lp) * (0.02 + 0.2 * clamp01(t / hit))
    if (t < hit) v += lp * 0.5 * Math.pow(t / hit, 3)

    // The impact: a falling low tone and a short soft thump.
    if (t >= hit) {
      const d = t - hit
      const glide = 48 + 34 * Math.exp(-d * 6)
      v += Math.sin(TAU * glide * d) * Math.exp(-d / 0.9) * 0.9
      v += lp * Math.exp(-d / 0.12) * 0.6
      // A high glint as the core lights.
      v += Math.sin(TAU * 1318.5 * d) * Math.exp(-d / 0.5) * 0.08
    }
    // In without a click, out to silence.
    v *= smooth(clamp01(t / 0.15)) * smooth(clamp01((secs - t) / 1.5))
    out[i] = v
  }
  return wav(out, 0.85)
}

/** The quiet bed under the interface: a slow-breathing low pad. */
function ambient() {
  const secs = 40
  const n = RATE * secs
  const out = new Float32Array(n)
  const notes = [55, 82.41, 110, 164.81, 246.94]
  for (let i = 0; i < n; i++) {
    const t = i / RATE
    let v = 0
    notes.forEach((f, k) => {
      const breathe = 0.6 + 0.4 * Math.sin(TAU * (0.05 + k * 0.013) * t + k * 1.7)
      const drift = 0.002 * Math.sin(TAU * 0.11 * t + k)
      v += (breathe / (1 + k * 0.5)) * (Math.sin(TAU * f * (1 + drift) * t) + 0.5 * Math.sin(TAU * (f + 0.4) * t))
    })
    v *= smooth(clamp01(t / 4)) * smooth(clamp01((secs - t) / 8))
    out[i] = v
  }
  return wav(out, 0.6)
}

writeFileSync(join(OUT, 'boot-music.wav'), boot())
writeFileSync(join(OUT, 'ambient.wav'), ambient())
console.log('wrote public/audio/boot-music.wav and ambient.wav')
