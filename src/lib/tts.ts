import {
  env,
  USE_ELEVENLABS,
  BACKEND,
  TTS_ENGINE,
  KOKORO_VOICE,
  BRIDGE_HTTP_URL,
  VOICE_STYLE,
} from '../config'
import * as kokoro from './kokoro'
import { caps } from './capabilities'

/**
 * Speech output.
 *
 * The browser's own speechSynthesis is the default because it is by far the
 * fastest thing available: it runs on-device, so there is no request, no
 * generation wait and no download — speech starts on the next frame. A cloud
 * voice sounds better but costs a few hundred milliseconds per sentence, and in
 * conversation that gap is much more noticeable than the timbre.
 *
 * Either way, text is cut at sentence boundaries as it streams in and spoken a
 * sentence at a time, so VESPER starts talking while Claude is still writing.
 *
 * The queue is an explicit array with a single pump rather than a promise
 * chain. A chain cannot be cut: cancelling mid-sentence left the chain's tail
 * unresolved forever, which wedged the whole assistant. An array can simply be
 * emptied.
 */

type Speaker = {
  /** Feed streamed text in. Complete sentences are spoken as they appear. */
  push: (delta: string) => void
  /** Speak a phrase ahead of anything still queued. Used for filler like
   *  "Working on it, sir" while a tool runs. */
  say: (text: string) => void
  /** No more text coming — flush the remainder and resolve when audio ends. */
  end: () => Promise<void>
  /** Cut it off mid-sentence (barge-in). Always settles `end()`. */
  cancel: () => void
  /** 0..1 output loudness for the visualiser. */
  level: () => number
}

// ---------------------------------------------------------------------------
// What he is saying right now
// ---------------------------------------------------------------------------

let speaking = ''
/** Sentences already said, each remembered until its echo can no longer land. */
let recent: { text: string; until: number }[] = []

/**
 * How long a finished sentence still counts as "him" to the echo filter.
 *
 * Recognition lags the speakers, and the browser's recogniser — the one this
 * machine uses — can deliver a whole sentence of his as one late transcript,
 * several seconds after it was spoken. At 1.8 s that transcript often arrived
 * after the sentence had been forgotten, matched nothing, and counted as the
 * user talking over him: he cut himself off mid-answer, which is the stutter.
 */
const ECHO_TAIL_MS = 4000

/**
 * Why you cannot hear him.
 *
 * Published on `window.__tts`. Speech has exactly four ways to fail silently —
 * the engine never started, the OS voice errored, every line was cancelled by
 * a barge-in, or nothing was ever queued — and from outside the page they are
 * indistinguishable. This tells them apart at a glance.
 */
export const diag = {
  engine: 'system' as 'system' | 'kokoro' | 'elevenlabs',
  /** Utterances handed to an engine — the OS voice or an audio element. */
  spoken: 0,
  /**
   * Of those, how many actually began producing sound.
   *
   * Counted for EVERY engine, which it did not used to be: this was incremented
   * only in speakNative's onstart, so on the ElevenLabs path — the good path,
   * the one a configured machine actually uses — it stayed at zero forever.
   * The diagnostics panel reads this to decide whether he is audible at all, so
   * a working cloud voice reported "no sound produced", and the T self-test
   * raised that as an error on screen. The verdict has to be about sound, not
   * about which code path produced it.
   */
  started: 0,
  /** Genuine engine failures, excluding deliberate cancels. */
  failures: 0,
  /** Last SpeechSynthesis error code, e.g. 'synthesis-failed'. */
  lastError: '',
  /** Set once the OS voice has proved unusable; the cloud voice takes over. */
  nativeBroken: false,
  /** Sentences rescued by the bridge's ElevenLabs proxy. */
  rescued: 0,
  voice: '',
  lastText: '',
  /** The last few start-of-speech holds, and the voice's learned speed then. */
  holds: [] as { ms: number; queued: number; ratio: number }[],
}

if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__tts = diag
}

/**
 * Once the OS voice has failed, stop asking it.
 *
 * A broken system voice is not a transient condition — it fails identically on
 * every sentence — so retrying it per line would make the whole answer stutter
 * through the same dead path. After the first real failure everything routes to
 * the bridge's speech proxy instead, which holds an ElevenLabs key already.
 */
let nativeBroken = false

let speakingAt = 0

/** When the current sentence started, or 0 if nothing is being spoken. The
 *  voice loop uses this to refuse to interrupt him in his own first syllable. */
export function speakingSince(): number {
  return speaking ? speakingAt : 0
}

/** `at` is when sound starts (or will), which may be a moment from now. */
function setSpeaking(text: string, at = Date.now()) {
  if (text) {
    if (speaking && speaking !== text) setSpeaking('')
    speaking = text
    speakingAt = at
    return
  }
  if (speaking) {
    const now = Date.now()
    recent = [...recent.filter((r) => r.until > now), { text: speaking, until: now + ECHO_TAIL_MS }].slice(-4)
  }
  speaking = ''
}

/**
 * What the microphone is likely to be hearing from the speakers right now.
 *
 * The voice loop reads this to recognise itself: the mic stays open while he
 * talks, so it hears every word he says and would otherwise treat his own
 * answer as a barge-in. Includes a short tail of the previous sentence,
 * because the gap between two sentences is exactly when the echo of the first
 * one lands. See `isEcho` in voice.ts.
 */
export function speakingNow(): string {
  const now = Date.now()
  const tail = recent.filter((r) => r.until > now).map((r) => r.text).join(' ')
  return `${speaking} ${tail}`.trim()
}

// ---------------------------------------------------------------------------
// Sentence boundaries
// ---------------------------------------------------------------------------

/** Sentence end, allowing a closing quote or bracket — curly ones included,
 *  since models emit typographic punctuation far more often than ASCII. */
const SENTENCE_END = /([.!?]["'')\]”’]?\s)|(\n\n)/

/** Full stops that are not sentence ends. Cutting on these puts an audible
 *  gap inside "Mr. Smith" and reads as a stutter. */
const ABBREVIATION =
  /(?:^|\s)(mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|e\.g|i\.e|approx|inc|ltd|co|no|vol|fig|dept|est|min|max|hr|hrs|a\.m|p\.m|u\.s|u\.k|no)\.$/i

/**
 * Nobody punctuates forever, but a model occasionally writes a long clause
 * with no terminator at all — and while it does, nothing is spoken. Past this
 * many characters, cut at the last word boundary and start talking.
 */
const MAX_UNSPOKEN = 220

// ---------------------------------------------------------------------------
// Voice selection
// ---------------------------------------------------------------------------

// Kept per style, so a voice picked for the butler is not resurrected as the
// "saved choice" after switching to the warm voice, and the other way round.
const VOICE_PREF_KEY = VOICE_STYLE === 'warm' ? 'vesper.voice.warm' : 'vesper.voice'

/**
 * The warm style's ranking: a female voice that sounds like a person.
 *
 * Quality matters more than accent here. Edge's "Online (Natural)" voices are
 * neural and streamed, and they are in a different league from anything that
 * ships with Windows — so they lead, with the gentlest of them first. Chrome
 * has none of those; its own Google voices come next, then the installed
 * Microsoft and macOS ones.
 */
function scoreWarm(v: SpeechSynthesisVoice): number {
  const n = v.name.toLowerCase()
  let s = 0

  if (/\b(aria|jenny|sonia|libby|ava|emma|michelle)\b/.test(n)) s += 90
  else if (/\b(natasha|clara|neerja|molly|maisie|ana|sara|nancy|amber|ashley|cora|elizabeth|jane)\b/.test(n)) s += 70
  else if (n.includes('google uk english female')) s += 75
  else if (n.includes('google us english')) s += 65
  else if (/\b(samantha|serena|kate|karen|moira|tessa|fiona|allison|susan|zoe|flo|shelley|sandy)\b/.test(n)) s += 70
  else if (/\b(zira|hazel|susan|heera|catherine)\b/.test(n)) s += 55

  if (n.includes('natural')) s += 60
  if (n.includes('premium')) s += 30
  else if (n.includes('enhanced')) s += 20

  if (/^en/i.test(v.lang)) s += 5

  // Male voices, and the novelty set.
  if (/\b(david|mark|george|james|ryan|guy|davis|tony|jason|eric|brian|andrew|christopher|roger|steffan|thomas|william|daniel|oliver|arthur|liam|connor|richard|ravi|prabhat)\b/.test(n) || /\bmale\b/.test(n)) {
    s -= 200
  }
  if (/grandma|grandpa|bubbles|jester|bells|boing|whisper|zarvox|superstar|trinoids|wobble|bahh|organ|cellos|bad news|good news/.test(n)) {
    s -= 200
  }
  return s
}

/**
 * Rank installed voices by how close they are to the character: a British
 * male, low and level, not a novelty voice.
 *
 * The big win on macOS is the Enhanced/Premium variant of Daniel. The stock
 * "Daniel" is a compact voice from a decade ago and sounds it; the Enhanced
 * download is free (System Settings → Accessibility → Spoken Content → System
 * Voice → Manage Voices) and once installed it appears here automatically.
 */
function score(v: SpeechSynthesisVoice): number {
  if (VOICE_STYLE === 'warm') return scoreWarm(v)
  const n = v.name.toLowerCase()
  let s = 0

  // The macOS British male, and the closest thing to the character available
  // without leaving the machine.
  if (n.startsWith('daniel')) s += 100
  // Windows and Edge. Ryan and Thomas are Edge's neural British men, and the
  // nearest thing on a PC to the character: measured, clear, unhurried.
  // George is the older voice built into Windows — British and male, but flat.
  else if (/\bryan\b/.test(n) && /en[-_]gb/i.test(v.lang)) s += 100
  else if (/\b(thomas|oliver|ethan|alfie|elliot|noah)\b/.test(n) && /en[-_]gb/i.test(v.lang)) s += 90
  else if (n.includes('google uk english male')) s += 85
  else if (/\b(oliver|arthur|jamie|malcolm)\b/.test(n)) s += 80
  else if (/\bgeorge\b/.test(n) && /en[-_]gb/i.test(v.lang)) s += 55
  // Newer macOS en-GB male voices — casual, but serviceable.
  else if (/\b(reed|rocko|eddy)\b/.test(n)) s += 40

  // Higher-quality variants of whatever matched above.
  if (n.includes('premium') || n.includes('natural')) s += 30
  else if (n.includes('enhanced')) s += 20

  if (/en[-_]gb/i.test(v.lang)) s += 25
  else if (/^en/i.test(v.lang)) s += 5

  // Voices that clearly aren't a butler.
  if (/grandma|grandpa|bubbles|jester|bells|boing|whisper|zarvox|superstar|trinoids|wobble|bahh|organ|cellos|bad news|good news/.test(n)) {
    s -= 200
  }
  // Female-presenting names across the English sets.
  if (/\b(flo|sandy|shelley|kate|serena|fiona|moira|karen|tessa|samantha|zoe|allison|ava|susan|hazel|sonia|libby|maisie|mia|abbi|bella|hollie|olivia|aria|jenny|zira)\b/.test(n)) {
    s -= 60
  }

  return s
}

/** Only voices that scored on a name match, not merely on being English —
 *  otherwise the picker cycles through a dozen US novelty voices. */
const USABLE = 40

/** Best-first list of usable voices — also what the voice picker cycles. */
export function candidateVoices(): SpeechSynthesisVoice[] {
  return speechSynthesis
    .getVoices()
    .filter((v) => /^en/i.test(v.lang))
    .map((v) => ({ v, s: score(v) }))
    .filter((x) => x.s >= USABLE)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.v)
}

let cachedVoice: SpeechSynthesisVoice | null | undefined

function pickVoice(): SpeechSynthesisVoice | null {
  if (cachedVoice !== undefined) return cachedVoice
  const all = speechSynthesis.getVoices()
  if (!all.length) return null // not loaded yet — try again next utterance

  // Honour an explicit choice made with the voice picker. A saved name that no
  // longer resolves is dropped rather than left to resurrect itself silently
  // if that voice is ever reinstalled.
  const saved = localStorage.getItem(VOICE_PREF_KEY)
  if (saved) {
    const hit = all.find((v) => v.name === saved)
    if (hit) return (cachedVoice = hit)
    localStorage.removeItem(VOICE_PREF_KEY)
  }

  cachedVoice = candidateVoices()[0] ?? all.find((v) => /^en/i.test(v.lang)) ?? null
  return cachedVoice
}

/** What the HUD should show. Reports the engine actually in use rather than
 *  always naming a speechSynthesis voice that a cloud or neural engine has
 *  quietly replaced. */
export function currentVoiceName(): string {
  if (USE_ELEVENLABS || caps().tts) return 'ElevenLabs'
  if (TTS_ENGINE === 'kokoro' && kokoro.isReady()) {
    return KOKORO_VOICE.replace(/^bm_/, '')
  }
  return pickVoice()?.name ?? 'default'
}

/** Step to the next candidate — lets you audition voices on your own machine
 *  rather than trusting a ranking to be right about how they sound. */
export function cycleVoice(): string {
  const list = candidateVoices()
  if (!list.length) return 'default'
  const now = pickVoice()
  const i = list.findIndex((v) => v.name === now?.name)
  const next = list[(i + 1) % list.length]
  localStorage.setItem(VOICE_PREF_KEY, next.name)
  cachedVoice = next
  return next.name
}

// Voices load asynchronously in Chrome; the first call usually returns nothing.
if (typeof speechSynthesis !== 'undefined') {
  speechSynthesis.addEventListener('voiceschanged', () => {
    cachedVoice = undefined
    pickVoice()
  })
  pickVoice()
}

// ---------------------------------------------------------------------------
// Shared output analyser
// ---------------------------------------------------------------------------

/**
 * One AudioContext for every sentence ever spoken.
 *
 * Blink caps a document at roughly six concurrent hardware contexts. Building
 * one per sentence and never closing it meant the visualiser died partway
 * through the first long answer, silently, because the constructor throw was
 * caught and ignored.
 */
let outCtx: AudioContext | null = null

function outputContext(): AudioContext | null {
  try {
    if (!outCtx) outCtx = new AudioContext()
    if (outCtx.state === 'suspended') void outCtx.resume()
    return outCtx
  } catch {
    return null
  }
}

/**
 * Create the speech output while a click or key press is being handled.
 *
 * Generated speech now plays through this context rather than an <audio>
 * element, and a context first made outside a user gesture can start
 * suspended — silent until something resumes it. Making it during power-on
 * avoids that.
 */
export function unlockSpeech(): void {
  outputContext()
}

// ---------------------------------------------------------------------------

/**
 * Nudge the delivery toward VESPER's cadence.
 *
 * speechSynthesis ignores SSML, so punctuation is the only prosody control
 * available — the engine pauses on commas and full stops. Making sure the
 * vocative "sir" is always set off by a comma buys the small beat before it
 * that does most of the characterisation.
 */
function shape(text: string): string {
  return (
    text
      // Models leak markdown even when told not to, and a synthesiser will
      // happily read "https colon slash slash" out loud. Strip the syntax and
      // keep the words.
      .replace(/^\s*Sources?:.*$/gim, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // [label](url) -> label
      // Stop before trailing punctuation, so "See https://x.com." keeps the
      // full stop that ends the sentence rather than having it eaten.
      .replace(/https?:\/\/[^\s]*[^\s.,;:!?)\]]/g, '')
      .replace(/[*_`#>]+/g, '')
      .replace(/^\s*[-•]\s+/gm, '')
      // The vocative wants its comma — that small beat before "sir" does most
      // of the characterisation. Anchored to a following pause or end of line
      // so the honorific is left alone: "Sir Isaac Newton" is not a vocative.
      .replace(/([^,\s])\s+(sir)(\s*[.,!?;:]|\s*$)/gi, '$1, $2$3')
      .replace(/\s+/g, ' ')
      .trim()
  )
}

type Item = {
  text: string
  /** The pause that follows this chunk: longer after a full stop than a comma. */
  pause: number
  /** Its audio, generation started the moment it was queued. null = system voice. */
  audio: Promise<AudioBuffer | null> | null
  /** Set once the audio exists: how long it plays, in ms. */
  readyMs?: number
}

/**
 * How fast this machine's voice runs, learned from every chunk generated.
 *
 * On a laptop or integrated graphics card the neural voice generates at
 * roughly the speed it speaks, so a long chunk queued behind a short one
 * arrives late and leaves a hole in the middle of the answer. Knowing the
 * rate lets the speaker hold the start just long enough that nothing after
 * it runs dry: a brief wait at the beginning instead of stutters throughout.
 */
const pace = {
  /** Generation time per millisecond of speech. Starts pessimistic. */
  ratio: 1.0,
  /** Milliseconds of speech per character of text. */
  msPerChar: 70,
}
/** Never hold the start longer than this, whatever the estimate says. */
const MAX_HOLD_MS = 2500

function learnPace(chars: number, genMs: number, speechMs: number) {
  // Short phrases are mostly fixed start-up cost and would make the voice look far slower than it is.
  if (chars < 8 || speechMs < 1500) return
  pace.ratio = pace.ratio * 0.6 + (genMs / speechMs) * 0.4
  pace.msPerChar = pace.msPerChar * 0.6 + (speechMs / chars) * 0.4
}

/** Who is speaking this reply. Chosen once, so a reply never changes voice halfway. */
type Engine = 'cloud' | 'kokoro' | 'system'

/**
 * The pauses between chunks, in seconds.
 *
 * Generated sentences come with silence at both ends, and a different amount
 * each time. That is trimmed off and replaced with these, so the rhythm is
 * even instead of lurching between a breath and a hole.
 */
const PAUSE_SENTENCE = 0.16
const PAUSE_CLAUSE = 0.06

/** A chunk that ends a sentence, allowing a closing quote or bracket. */
const ENDS_SENTENCE = /[.!?]["'’”)\]]?$/

/**
 * A long opening sentence is split at its first comma past this many
 * characters. The neural voice takes about as long to generate a sentence as to
 * say it, so the length of the first chunk is the silence before he speaks.
 */
const FIRST_CLAUSE_MIN = 28
/** ...only once this much follows the comma without the sentence ending, so he never says "sir." on its own. */
const FIRST_CLAUSE_REST = 15

/**
 * Stock phrases, generated once and kept: "Yes, sir?", "Working on it, sir."
 * and the rest. Those are said at exactly the moments a delay is most
 * noticeable (answering to his name, the start of a slow task), and with the
 * neural voice each one used to cost a second of generation every time.
 */
const ready = new Map<string, AudioBuffer>()
let speakersBusy = 0

/** Generate these in the background, one at a time, only while nothing else is speaking. */
export async function prewarm(lines: string[]): Promise<void> {
  if (TTS_ENGINE !== 'kokoro') return
  for (const line of lines) {
    const text = shape(line)
    if (!text || ready.has(text)) continue
    while (speakersBusy > 0) await new Promise((r) => setTimeout(r, 500))
    if (!kokoro.isReady() || kokoro.isUnavailable()) return
    const t0 = performance.now()
    const s = await kokoro.speak(text).catch(() => null)
    // Also how the first real answer knows this machine's pace.
    if (s) learnPace(text.length, performance.now() - t0, (s.audio.length / s.rate) * 1000)
    const buf = s ? toBuffer(s.audio, s.rate) : null
    if (buf) ready.set(text, buf)
  }
}

function pickEngine(): Engine {
  if (USE_ELEVENLABS || caps().tts || nativeBroken) return 'cloud'
  if (TTS_ENGINE === 'kokoro' && kokoro.isReady()) return 'kokoro'
  return 'system'
}

/** Cut the near-silence off both ends, keeping a little so no consonant is clipped. */
function trimmed(audio: Float32Array, rate: number): Float32Array {
  const floor = 0.006
  let a = 0
  let b = audio.length - 1
  while (a < b && Math.abs(audio[a]) < floor) a++
  while (b > a && Math.abs(audio[b]) < floor) b--
  const pad = Math.round(rate * 0.02)
  return audio.subarray(Math.max(0, a - pad), Math.min(audio.length, b + 1 + pad * 3))
}

function toBuffer(audio: Float32Array, rate: number): AudioBuffer | null {
  const ctx = outputContext()
  if (!ctx) return null
  const pcm = trimmed(audio, rate)
  if (pcm.length < rate * 0.05) return null
  const buf = ctx.createBuffer(1, pcm.length, rate)
  buf.copyToChannel(pcm as Float32Array<ArrayBuffer>, 0)
  return buf
}

async function decode(data: ArrayBuffer | null): Promise<AudioBuffer | null> {
  const ctx = outputContext()
  if (!data || !ctx) return null
  const b = await ctx.decodeAudioData(data)
  return toBuffer(b.getChannelData(0), b.sampleRate)
}

export function createSpeaker(): Speaker {
  const queue: Item[] = []
  let buffer = ''
  let cancelled = false
  let outLevel = 0
  let pumping = false
  let engine: Engine | null = null
  /**
   * Generation runs one chunk at a time, in order, but as far ahead as the
   * text allows. It used to start only one sentence ahead of playback, so a
   * sentence longer than the one being spoken arrived late: a gap in the
   * middle of the answer, every time the next sentence was the longer one.
   */
  let generating: Promise<unknown> = Promise.resolve()
  /** Nothing queued yet: the next chunk is the first thing he says. */
  let first = true
  /** Counted in speakersBusy, so background prewarming waits for this one. */
  let counted = false
  /** Length of the last chunk queued, which bounds the next one. */
  let lastLen = 0
  const release = () => {
    if (counted) {
      counted = false
      speakersBusy--
    }
  }

  let nativeInFlight = false
  let drained: Array<() => void> = []
  /** Stops whatever chunk is playing or scheduled. */
  let stopCurrent: (() => void) | null = null
  let analyser: AnalyserNode | null = null
  let bins: Uint8Array<ArrayBuffer> | null = null
  /** When the last chunk ends, on the AudioContext clock, and the pause owed after it. */
  let endsAt = 0
  let owed = 0

  const settleDrained = () => {
    const waiting = drained
    drained = []
    for (const r of waiting) r()
  }

  const engineNow = () => (engine ??= pickEngine())

  /**
   * How long to wait before starting, given `inHand` ms of audio ready to
   * play: the worst shortfall between when each queued chunk will finish
   * generating and when it will be needed.
   */
  function holdFor(inHand: number): number {
    let covered = inHand
    let generated = 0
    let need = 0
    for (const it of queue) {
      if (it.readyMs != null) {
        covered += it.readyMs + it.pause * 1000
        continue
      }
      const speech = it.text.length * pace.msPerChar
      generated += speech * pace.ratio
      need = Math.max(need, generated - covered)
      covered += speech + it.pause * 1000
    }
    return Math.min(MAX_HOLD_MS, need)
  }

  function synthesise(text: string): Promise<AudioBuffer | null> | null {
    const e = engineNow()
    if (e === 'system') {
      diag.engine = 'system'
      return null
    }
    diag.engine = e === 'cloud' ? 'elevenlabs' : 'kokoro'
    const kept = e === 'kokoro' ? ready.get(text) : undefined
    if (kept) return Promise.resolve(kept)
    const job = generating.then(async () => {
      if (cancelled) return null
      try {
        if (e === 'cloud') return await decode(await fetchCloudAudio(text))
        const t0 = performance.now()
        const s = await kokoro.speak(text)
        if (!s) return null
        learnPace(text.length, performance.now() - t0, (s.audio.length / s.rate) * 1000)
        return toBuffer(s.audio, s.rate)
      } catch {
        return null
      }
    })
    generating = job
    return job
  }

  const enqueue = (sentence: string, priority = false) => {
    if (cancelled) return
    // Shape once here so every engine gets the same text: stripped markdown,
    // and the comma before "sir" that buys the beat.
    const text = shape(sentence)
    if (!text) return
    first = false
    if (!counted) {
      counted = true
      speakersBusy++
    }
    const item: Item = {
      text,
      pause: ENDS_SENTENCE.test(text) ? PAUSE_SENTENCE : PAUSE_CLAUSE,
      audio: synthesise(text),
    }
    void item.audio?.then((b) => {
      if (b) item.readyMs = b.duration * 1000
    })
    if (priority) queue.unshift(item)
    else queue.push(item)
    lastLen = text.length
    void pump()
  }

  /**
   * Queue a sentence, cut at its commas if it is much longer than the chunk
   * before it. With the neural voice the next chunk has to be generated while
   * this one plays, so each may only be about half as long again as the last:
   * a short opening clause followed by one enormous sentence left a hole of
   * several seconds between them.
   */
  const enqueueSentence = (sentence: string) => {
    if (engineNow() !== 'kokoro') return enqueue(sentence)
    let rest = sentence
    for (;;) {
      const budget = Math.max(90, lastLen * 1.5)
      if (rest.length <= budget) break
      const clause = /[,;:–—]\s/g
      let best = -1
      for (let m = clause.exec(rest); m; m = clause.exec(rest)) {
        const cut = m.index + m[0].length
        if (cut < 30 || rest.length - cut < 20) continue
        if (cut <= budget) best = cut
        else {
          if (best < 0) best = cut
          break
        }
      }
      if (best < 0) break
      enqueue(rest.slice(0, best))
      rest = rest.slice(best)
    }
    enqueue(rest)
  }

  async function pump(): Promise<void> {
    if (pumping) return
    pumping = true
    try {
      for (;;) {
        if (cancelled) break
        const item = queue.shift()
        if (!item) break
        await speakOne(item)
      }
    } finally {
      pumping = false
      if (cancelled || !queue.length) settleDrained()
    }
  }

  async function speakOne(item: Item): Promise<void> {
    if (cancelled) return
    try {
      const buf = item.audio ? await item.audio : null
      if (cancelled) return
      if (buf) {
        // Nothing playing (the start of the answer, or after running dry):
        // hold just long enough that the chunks behind this one are ready in
        // time. See `pace`.
        const ctx = outputContext()
        if (engine === 'kokoro' && ctx && ctx.currentTime >= endsAt) {
          const hold = holdFor(buf.duration * 1000 + item.pause * 1000)
          diag.holds = [...diag.holds.slice(-5), { ms: Math.round(hold), queued: queue.length, ratio: +pace.ratio.toFixed(2) }]
          if (hold > 60) await new Promise((r) => setTimeout(r, hold))
          if (cancelled) return
        }
        await playBuffer(buf, item)
        return
      }

      // No audio: the system voice, chosen or as the fallback for a chunk whose
      // generation failed.
      const spoke = await speakNative(item.text)
      if (spoke || cancelled) return

      // The OS voice produced no sound. That is not recoverable by retrying it,
      // so latch it off and rescue this sentence through the bridge's speech
      // proxy. Losing the better timbre is a far smaller failure than an
      // assistant that answers in silence.
      if (!nativeBroken) {
        nativeBroken = true
        diag.nativeBroken = true
        diag.engine = 'elevenlabs'
        console.warn('[vesper] system voice is not producing sound — using the bridge speech proxy from here on')
      }
      const rescue = await decode(await fetchCloudAudio(item.text)).catch(() => null)
      if (rescue && !cancelled) {
        diag.rescued++
        await playBuffer(rescue, item)
      }
    } finally {
      if (speaking === item.text) setSpeaking('')
    }
  }

  const speakNative = (text: string) =>
    new Promise<boolean>((resolve) => {
      // Chrome's speechSynthesis wedges after cancel().
      //
      // This is the single most likely reason a whole session goes silent. The
      // engine is a global singleton, `cancel()` can leave its queue in a state
      // where every subsequent speak() is accepted and then never spoken — no
      // error, no events, just silence for the rest of the page's life. Barge-in
      // calls cancel() constantly now that the microphone stays open, so what
      // used to be a rare quirk became the common case.
      //
      // resume() is the documented un-wedge. It is a no-op when nothing is
      // paused, so it is safe to fire before every utterance.
      speechSynthesis.resume()

      const u = new SpeechSynthesisUtterance(text)
      const voice = pickVoice()
      if (voice) u.voice = voice
      u.lang = voice?.lang ?? 'en-GB'
      // Deliberate, and deliberately invariant — the character's pace does not
      // change with stakes, and that steadiness is most of the effect. This
      // lands around 130 wpm, below the median for film dialogue.
      u.rate = VOICE_STYLE === 'warm' ? 0.96 : 0.92
      // Mid-baritone, and *not* pushed lower for gravitas. The voice is
      // clarity-weighted rather than chest-weighted; dropping it further reads
      // as a film-trailer voiceover, which is the wrong character entirely.
      // The warm voice is left at its natural pitch: the neural voices carry
      // their own inflection and bending them only makes them sound synthetic.
      u.pitch = VOICE_STYLE === 'warm' ? 1 : 0.95

      // speechSynthesis exposes no amplitude, so drive the reactor from a
      // synthetic envelope. It only has to look like speech, not match it.
      let raf = 0
      let t = 0
      const tick = () => {
        t += 0.08
        outLevel =
          0.35 +
          Math.abs(Math.sin(t * 2.1)) * 0.3 +
          Math.abs(Math.sin(t * 5.7)) * 0.2
        raf = requestAnimationFrame(tick)
      }
      tick()

      let done = false
      let started = false
      let watchdog: ReturnType<typeof setTimeout> | null = null
      let keepalive: ReturnType<typeof setInterval> | null = null

      const finish = () => {
        if (done) return
        done = true
        nativeInFlight = false
        if (watchdog) clearTimeout(watchdog)
        if (keepalive) clearInterval(keepalive)
        cancelAnimationFrame(raf)
        // Held rather than zeroed, so the orb doesn't collapse in the gap
        // between two sentences of the same answer.
        outLevel = 0.12
        // The whole point of the boolean: `true` only if sound actually began.
        resolve(started)
      }

      u.onstart = () => {
        started = true
        setSpeaking(text)
        diag.started++
        diag.lastError = ''
        if (watchdog) clearTimeout(watchdog)
        // Chrome stops speaking after roughly fifteen seconds unless the engine
        // is nudged. A pause/resume pair is the standard keepalive and is
        // inaudible; without it long answers cut off mid-sentence.
        keepalive = setInterval(() => {
          if (done) return
          speechSynthesis.pause()
          speechSynthesis.resume()
        }, 5000)
      }
      u.onend = finish
      // Swallowing this was a mistake. When the OS voice fails there is no
      // other signal at all — no exception, no silence you can detect from
      // code — so an unlogged onerror turns a broken voice into an unexplained
      // quiet app, which is exactly the bug that took three attempts to find.
      u.onerror = (e) => {
        const code = String((e as SpeechSynthesisErrorEvent).error ?? 'unknown')
        diag.lastError = code
        // 'interrupted' and 'canceled' are us, cancelling deliberately on a
        // barge-in. Everything else means the engine could not speak.
        if (code !== 'interrupted' && code !== 'canceled') {
          diag.failures++
          console.error(`[vesper] speech failed (${code}) on voice "${u.voice?.name ?? 'default'}"`)
        }
        finish()
      }

      // If `start` never arrives the engine has swallowed the utterance, and
      // nothing else will ever tell us — no error fires. Un-wedge and try once
      // more; if that also goes nowhere, resolve rather than hang, because a
      // silent sentence is recoverable and a stuck queue is not.
      watchdog = setTimeout(() => {
        if (done || started) return
        console.warn('[vesper] speech did not start — un-wedging the engine')
        speechSynthesis.cancel()
        speechSynthesis.resume()
        try {
          speechSynthesis.speak(u)
        } catch {
          finish()
          return
        }
        watchdog = setTimeout(() => {
          if (done || started) return
          console.error('[vesper] speech engine is not responding — switching to the cloud voice')
          diag.failures++
          diag.lastError = diag.lastError || 'no-start'
          finish()
        }, 1500)
      }, 700)
      diag.spoken++
      diag.lastText = text.slice(0, 60)
      diag.voice = u.voice?.name ?? 'default'
      nativeInFlight = true
      speechSynthesis.speak(u)
    })

  /**
   * One chunk, straight into the shared AudioContext and timed against the
   * end of the previous one, so the pause between them is the one chosen above
   * rather than however long an <audio> element took to start.
   */
  const playBuffer = (buf: AudioBuffer, item: Item) =>
    new Promise<void>((resolve) => {
      const ctx = outputContext()
      if (!ctx) {
        resolve()
        return
      }
      if (!analyser) {
        analyser = ctx.createAnalyser()
        analyser.fftSize = 256
        analyser.connect(ctx.destination)
        bins = new Uint8Array(analyser.frequencyBinCount)
      }
      const src = ctx.createBufferSource()
      src.buffer = buf
      src.connect(analyser)

      const at = Math.max(ctx.currentTime + 0.01, endsAt + owed)
      endsAt = at + buf.duration
      owed = item.pause
      // The echo filter and the self-interrupt guard both key off the moment
      // sound starts, not the moment the sentence was queued.
      setSpeaking(item.text, Date.now() + (at - ctx.currentTime) * 1000)

      diag.spoken++
      diag.lastText = item.text.slice(0, 60)
      diag.voice = diag.engine === 'kokoro' ? KOKORO_VOICE : 'ElevenLabs'
      if (ctx.state === 'running') {
        diag.started++
        diag.lastError = ''
      } else {
        diag.lastError = `audio-context-${ctx.state}`
      }

      let raf = 0
      const tick = () => {
        if (analyser && bins) {
          analyser.getByteFrequencyData(bins)
          let sum = 0
          for (let i = 2; i < bins.length; i++) sum += bins[i]
          outLevel = Math.min(1, (sum / (bins.length - 2) / 255) * 3.5)
        }
        raf = requestAnimationFrame(tick)
      }
      tick()

      let done = false
      const finish = () => {
        if (done) return
        done = true
        cancelAnimationFrame(raf)
        // Held rather than zeroed, so the orb doesn't collapse in the pause
        // between two chunks of the same answer.
        outLevel = 0.12
        if (stopCurrent === stop) stopCurrent = null
        resolve()
      }
      const stop = () => {
        try {
          src.stop()
        } catch {
          /* not started yet, or already stopped */
        }
        endsAt = 0
        owed = 0
        finish()
      }
      stopCurrent = stop
      src.onended = finish
      src.start(at)
    })

  return {
    say(text) {
      enqueue(text, true)
    },
    push(delta) {
      if (cancelled) return
      buffer += delta

      // The neural voice generates about as fast as it speaks, so a long first
      // sentence is a long silence. Say its first clause on its own and let
      // the rest generate while that plays.
      if (first && engineNow() === 'kokoro') {
        const comma = /[,;:–—]\s/.exec(buffer.slice(FIRST_CLAUSE_MIN))
        if (comma) {
          const cut = FIRST_CLAUSE_MIN + comma.index + comma[0].length
          const rest = buffer.slice(cut)
          if (rest.length >= FIRST_CLAUSE_REST && !SENTENCE_END.test(rest) && !SENTENCE_END.test(buffer.slice(0, cut))) {
            enqueue(buffer.slice(0, cut))
            buffer = rest
          }
        }
      }

      // Drain every complete sentence sitting in the buffer.
      for (;;) {
        const m = SENTENCE_END.exec(buffer)
        if (!m) break
        const cut = m.index + m[0].length
        const candidate = buffer.slice(0, cut)
        // "Mr. Smith" is not two sentences. Leave the text in the buffer and
        // wait for a boundary that actually ends something.
        if (ABBREVIATION.test(candidate.trimEnd())) {
          const rest = buffer.slice(cut)
          if (!SENTENCE_END.test(rest)) break
          // Re-scan from after this false boundary by folding it forward.
          const next = SENTENCE_END.exec(rest)!
          const wider = cut + next.index + next[0].length
          enqueueSentence(buffer.slice(0, wider))
          buffer = buffer.slice(wider)
          continue
        }
        enqueueSentence(candidate)
        buffer = buffer.slice(cut)
      }

      // Unpunctuated prose would otherwise sit here silently until the answer
      // ended, defeating the whole point of streaming.
      if (buffer.length > MAX_UNSPOKEN) {
        const cut = buffer.lastIndexOf(' ', MAX_UNSPOKEN)
        if (cut > 40) {
          enqueue(buffer.slice(0, cut))
          buffer = buffer.slice(cut)
        }
      }
    },
    async end() {
      if (buffer.trim()) {
        enqueueSentence(buffer)
        buffer = ''
      }
      if (cancelled) return
      if (pumping || queue.length) await new Promise<void>((resolve) => drained.push(resolve))
      release()
    },
    cancel() {
      if (cancelled) return
      cancelled = true
      buffer = ''
      queue.length = 0
      // Keep the echo tail: the words already in the air still have to be
      // recognised and discarded, even though he has stopped adding to them.
      setSpeaking('')

      // Only reach for the global cancel if this speaker actually has a native
      // utterance out — speechSynthesis.cancel() is document-wide and would
      // otherwise silence an unrelated speaker mid-word.
      if (nativeInFlight) {
        nativeInFlight = false
        speechSynthesis.cancel()
        // Always pair the cancel with a resume — see the note in speakNative.
        // Leaving the engine cancelled is what silences every later sentence.
        speechSynthesis.resume()
      }
      stopCurrent?.()
      release()
      outLevel = 0
      settleDrained()
    },
    level: () => outLevel,
  }
}

/** Only used when USE_ELEVENLABS is on. Bridge proxy first (it already holds
 *  the key), then a direct key, then null to fall back to the native voice. */
async function fetchCloudAudio(text: string): Promise<ArrayBuffer | null> {
  if (BACKEND === 'bridge') {
    try {
      const res = await fetch(`${BRIDGE_HTTP_URL}/tts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      })
      if (res.ok) return await res.arrayBuffer()
    } catch {
      /* fall through */
    }
  }

  if (env.elevenKey) {
    try {
      const res = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${env.elevenVoiceId}/stream` +
          `?output_format=mp3_22050_32&optimize_streaming_latency=3`,
        {
          method: 'POST',
          headers: {
            'xi-api-key': env.elevenKey,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            text,
            model_id: 'eleven_flash_v2_5',
            voice_settings: {
              stability: 0.4,
              similarity_boost: 0.75,
              speed: 1.05,
            },
          }),
        },
      )
      if (res.ok) return await res.arrayBuffer()
    } catch {
      /* fall through */
    }
  }

  return null
}
