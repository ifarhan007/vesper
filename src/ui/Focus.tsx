import { useEffect, useRef } from 'react'
import { useStore } from '../store'
import './dashboard-focus.css'

/**
 * The centre of the focus layout: a holographic globe where the 3D ring used
 * to be, with light falling behind it.
 *
 * Every line of it is generated here, none taken from an image: the rings are
 * an SVG (Rings), the globe a sphere drawn on a canvas (Globe), both in the
 * theme colour. It breathes with the voice level, read in a frame loop rather
 * than through React, for the same reason the voice trace does: the level
 * changes every frame and nothing else here needs to re-render for it.
 *
 * Both are far cheaper to draw than the old ring's full-screen shader, which
 * matters on a machine whose one graphics chip may also be busy.
 */
export function Orb() {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let raf = 0
    let smooth = 0
    let last = performance.now()
    const tick = (now: number = performance.now()) => {
      // Eased by elapsed time, not per frame, so it breathes at the same pace
      // whether the screen is drawing 30 frames a second or 144.
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      const el = ref.current
      if (el) {
        const { level, phase } = useStore.getState()
        const busy = phase === 'thinking' || phase === 'tooling'
        const want = phase === 'offline' ? 0 : Math.max(level, busy ? 0.35 : 0.08)
        smooth += (want - smooth) * Math.min(1, dt * 9)
        el.style.setProperty('--lvl', smooth.toFixed(3))
      }
      raf = requestAnimationFrame(tick)
    }
    tick()
    return () => cancelAnimationFrame(raf)
  }, [])

  return (
    <div className="dash-orb" ref={ref} aria-hidden="true">
      <i className="orb-glow" />
      <Rings />
      <Globe />
      <i className="orb-core" />
    </div>
  )
}

const TAU = Math.PI * 2
/** The globe is seen from a little above; its equator is an ellipse this tilted. */
const TILT = 0.3
/** Seconds for one turn about its own axis. */
const TURN_S = 44
/** The unwrapped surface, in texels. */
const TW = 1024
const TH = 512

/**
 * The soft light inside the globe: brightest a little above centre, fading
 * to nothing at the rim. Generated, like everything else in Vesper's globe;
 * nothing here is taken from a picture.
 */
function glowAt(u: number, v: number): number {
  const d = u * u + (v - 0.08) * (v - 0.08)
  return Math.min(255, 150 * Math.exp(-d * 3.2) + 26 * Math.exp(-d * 0.6))
}

/**
 * The globe's surface: faint grid lines and rows of small points of light.
 *
 * Even all the way round, with no join: every size is measured on the sphere
 * itself, so a dot near the pole is the same size, and as far from its
 * neighbours, as one on the equator.
 */
function surface(): Uint8Array {
  const tex = new Uint8Array(TW * TH)
  /** Grid every 30 degrees. */
  const GRID = Math.PI / 6
  /** Rows of points every 7.5 degrees, points along each row about as far apart. */
  const ROW = Math.PI / 24
  /** Sizes on the sphere, in radians: the line half-width, the point radius, and the soft edge. */
  const LINE = 0.0045
  const DOT = 0.0105
  const SOFT = 0.006
  const LINE_A = 70
  const DOT_A = 235
  const edge = (d: number, r: number) => Math.max(0, Math.min(1, (r - d) / SOFT + 0.5))

  for (let ty = 0; ty < TH; ty++) {
    const lat = ((ty + 0.5) / TH) * Math.PI - Math.PI / 2
    const cl = Math.cos(lat)
    // The nearest row of points, and how many points fit round it.
    const band = Math.round(lat / ROW)
    const bandLat = band * ROW
    const perRow = Math.max(1, Math.round((TAU * Math.cos(bandLat)) / ROW))
    const step = TAU / perRow
    // Alternate rows are offset by half a step.
    const shift = band % 2 ? step / 2 : 0
    for (let tx = 0; tx < TW; tx++) {
      const lon = ((tx + 0.5) / TW) * TAU
      // Grid: distance along the surface to the nearest meridian and parallel.
      const dm = Math.abs(lon - Math.round(lon / GRID) * GRID) * cl
      const dp = Math.abs(lat - Math.round(lat / GRID) * GRID)
      // The parallels stop short of the poles, where they would pile up.
      const line = Math.max(Math.abs(lat) < 1.3 ? edge(dm, LINE) : 0, Math.abs(lat) < 1.2 ? edge(dp, LINE) : 0)
      // Points: distance to the nearest one on the nearest row.
      const k = Math.round((lon - shift) / step)
      const dl = (lon - shift - k * step) * Math.cos(bandLat)
      const dy = lat - bandLat
      const dot = Math.abs(bandLat) < 1.45 ? edge(Math.sqrt(dl * dl + dy * dy), DOT) : 0
      tex[ty * TW + tx] = Math.round(Math.max(line * LINE_A, dot * DOT_A))
    }
  }
  return tex
}

/** "rgb(1, 2, 3)" or "color(srgb 0.1 0.2 0.3)" to bytes. */
function rgbOf(css: string): [number, number, number] {
  const n = css.match(/-?[\d.]+/g)?.map(Number) ?? [160, 220, 255]
  return css.startsWith('color(') ? [n[0] * 255, n[1] * 255, n[2] * 255] : [n[0], n[1], n[2]]
}

/**
 * The globe in the middle of the rings, turning about its own axis.
 *
 * The surface is generated once as a flat map (see surface), and every frame
 * that map is wrapped back onto a sphere a little further round, with a soft
 * light inside that stays still (see glowAt).
 */
function Globe() {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches

    const tex: Uint8Array = surface()

    // For each pixel inside the disc: where it is, and which point of the map
    // it shows when the globe has not turned at all. Worked out once per size.
    let size = 0
    let count = 0
    let where = new Uint32Array(0)
    let column = new Float32Array(0)
    let row = new Uint32Array(0)
    /** The picture's still light at each pixel of the disc. */
    let light = new Uint8Array(0)
    let out: ImageData | null = null
    let painted = ''
    const fit = () => {
      const dpr = Math.min(1.5, window.devicePixelRatio || 1)
      size = Math.max(2, Math.min(520, Math.round(canvas.getBoundingClientRect().width * dpr)))
      canvas.width = canvas.height = size
      out = ctx.createImageData(size, size)
      painted = ''
      where = new Uint32Array(size * size)
      column = new Float32Array(size * size)
      row = new Uint32Array(size * size)
      light = new Uint8Array(size * size)
      count = 0
      const sinT = Math.sin(TILT)
      const cosT = Math.cos(TILT)
      for (let py = 0; py < size; py++) {
        for (let px = 0; px < size; px++) {
          const u = ((px + 0.5) / size) * 2 - 1
          const v = 1 - ((py + 0.5) / size) * 2
          const d = u * u + v * v
          if (d >= 1) continue
          const z = Math.sqrt(1 - d)
          const gy = v * cosT + z * sinT
          const gz = -v * sinT + z * cosT
          where[count] = (py * size + px) * 4
          column[count] = (Math.atan2(u, gz) / TAU + 0.5) * TW
          row[count] = Math.min(TH - 1, Math.floor((Math.asin(Math.max(-1, Math.min(1, gy))) / Math.PI + 0.5) * TH)) * TW
          light[count] = glowAt(u, v)
          count++
        }
      }
    }
    fit()
    const watch = new ResizeObserver(fit)
    watch.observe(canvas)

    let raf = 0
    let last = performance.now()
    let turned = 0
    let frame = 0
    /** The speed actually used, eased toward the one wanted, so it never jumps. */
    let speed = 1
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      raf = requestAnimationFrame(tick)
      if (document.hidden || !tex || !out) return
      const { phase } = useStore.getState()
      const want = phase === 'thinking' || phase === 'tooling' ? 2.2 : 1
      speed += (want - speed) * Math.min(1, dt * 1.5)
      // Clockwise seen from above: the near side moves from right to left.
      if (!still) turned -= (dt / TURN_S) * TW * speed
      turned = ((turned % TW) + TW) % TW

      const data = out.data
      // The colour follows the phase. Re-read now and then, and only repainted when it moves.
      if (frame++ % 8 === 0) {
        const css = getComputedStyle(canvas).color
        if (css !== painted) {
          painted = css
          const [r, g, b] = rgbOf(css)
          for (let i = 0; i < count; i++) {
            const o = where[i]
            data[o] = r
            data[o + 1] = g
            data[o + 2] = b
          }
        }
      }
      for (let i = 0; i < count; i++) {
        let t = column[i] - turned
        if (t < 0) t += TW
        const t0 = t | 0
        const f = t - t0
        const base = row[i]
        const a0 = tex[base + (t0 >= TW ? t0 - TW : t0)]
        const a1 = tex[base + (t0 + 1 >= TW ? t0 + 1 - TW : t0 + 1)]
        const v = light[i] + a0 + (a1 - a0) * f
        data[where[i] + 3] = v > 255 ? 255 : v
      }
      ctx.putImageData(out, 0, 0)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      watch.disconnect()
    }
  }, [])

  return <canvas ref={ref} className="orb-spin" />
}

/** A smooth closed outline whose radius drifts with a few slow waves. */
function wavy(r: number, waves: [number, number, number][], points = 180): string {
  let d = ''
  for (let i = 0; i <= points; i++) {
    const t = (i / points) * TAU
    const rr = r + waves.reduce((sum, [amp, freq, phase]) => sum + amp * Math.sin(freq * t + phase), 0)
    d += `${i ? 'L' : 'M'}${(Math.cos(t) * rr).toFixed(2)} ${(Math.sin(t) * rr).toFixed(2)}`
  }
  return d + 'Z'
}

/** An arc of a circle, from one angle to another, in degrees. */
function arc(r: number, from: number, to: number): string {
  const p = (deg: number) => [Math.cos((deg * Math.PI) / 180) * r, Math.sin((deg * Math.PI) / 180) * r].map((n) => n.toFixed(2)).join(' ')
  return `M${p(from)}A${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${p(to)}`
}

/** Fixed, so the specks land in the same places every time. */
const SPECKS = Array.from({ length: 70 }, (_, i) => {
  const a = (i * 137.508 * Math.PI) / 180
  const r = 52 + ((i * 7919) % 29)
  return { x: Math.cos(a) * r, y: Math.sin(a) * r, s: 0.35 + ((i * 31) % 7) / 10 }
})

const OUTLINES = [
  wavy(84, [[2.2, 5, 0.3], [1.1, 9, 1.7]]),
  wavy(87.5, [[2.6, 4, 2.1], [0.9, 11, 0.4]]),
  wavy(81.5, [[1.8, 6, 4.0], [1.2, 3, 0.9]]),
]
const BRIGHT_ARCS = [arc(71, 200, 250), arc(71, 330, 352), arc(76, 30, 80), arc(64, 110, 128)]

/**
 * The rings around the globe, drawn here rather than taken from a picture so
 * that every line of Vesper's artwork is her own: thin circles, a segmented
 * band, a ring of fine ticks, a few bright arcs, three softly wavy outlines
 * and scattered specks of light. They turn slowly clockwise; the globe inside
 * turns on its own axis.
 */
function Rings() {
  return (
    <svg className="orb-rings" viewBox="-100 -100 200 200" aria-hidden="true">
      <g className="orb-rings-turn">
        <g className="rg-soft">
          {OUTLINES.map((d, i) => (
            <path key={i} d={d} />
          ))}
        </g>
        <circle className="rg-line" r="47.5" />
        <circle className="rg-line" r="57" />
        <circle className="rg-band" r="52.2" pathLength="96" />
        <circle className="rg-line" r="61" />
        <circle className="rg-ticks" r="66" pathLength="240" />
        <circle className="rg-line rg-faint" r="71" />
        <g className="rg-bright">
          {BRIGHT_ARCS.map((d, i) => (
            <path key={i} d={d} />
          ))}
        </g>
        <g className="rg-specks">
          {SPECKS.map((p, i) => (
            <circle key={i} cx={p.x.toFixed(2)} cy={p.y.toFixed(2)} r={p.s} />
          ))}
        </g>
      </g>
    </svg>
  )
}

type Streak ={ x: number; y: number; len: number; speed: number; alpha: number; width: number }

/**
 * Thin streaks of light falling behind the globe. Decoration, and cheap: a few
 * dozen lines on a 2D canvas, paused while the window is hidden.
 */
export function Rain() {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return

    let w = 0
    let h = 0
    let streaks: Streak[] = []
    const spawn = (anywhere: boolean): Streak => ({
      x: Math.random() * w,
      y: anywhere ? Math.random() * h : -Math.random() * h * 0.4,
      len: h * (0.08 + Math.random() * 0.22),
      speed: h * (0.05 + Math.random() * 0.14),
      alpha: 0.25 + Math.random() * 0.55,
      width: Math.random() < 0.2 ? 3 : 2,
    })
    const size = () => {
      const r = canvas.getBoundingClientRect()
      w = canvas.width = Math.max(1, Math.round(r.width))
      h = canvas.height = Math.max(1, Math.round(r.height))
      streaks = Array.from({ length: Math.round(w / 22) }, () => spawn(true))
    }
    size()
    const watch = new ResizeObserver(size)
    watch.observe(canvas)

    let raf = 0
    let last = performance.now()
    /** Eased toward the pace the phase asks for, so the fall speeds up and slows down rather than lurching. */
    let pace = 1
    let colour = ''
    let frame = 0
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      if (!document.hidden) {
        const { phase } = useStore.getState()
        const want = phase === 'thinking' || phase === 'tooling' ? 2.2 : phase === 'speaking' ? 1.4 : 1
        pace += (want - pace) * Math.min(1, dt * 1.5)
        // A style lookup forces the browser to settle styles first. Every frame,
        // that was a small stall sixty times a second; the colour changes rarely.
        if (frame++ % 15 === 0) colour = getComputedStyle(canvas).color
        ctx.clearRect(0, 0, w, h)
        for (let i = 0; i < streaks.length; i++) {
          const s = streaks[i]
          s.y += s.speed * pace * dt
          if (s.y - s.len > h) streaks[i] = spawn(false)
          const g = ctx.createLinearGradient(0, s.y - s.len, 0, s.y)
          g.addColorStop(0, 'transparent')
          g.addColorStop(1, colour)
          ctx.globalAlpha = s.alpha
          ctx.fillStyle = g
          ctx.fillRect(s.x, s.y - s.len, s.width, s.len)
        }
        ctx.globalAlpha = 1
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      watch.disconnect()
    }
  }, [])

  return <canvas ref={ref} className="dash-rain" aria-hidden="true" />
}
