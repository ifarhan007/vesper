import { useEffect, useMemo, useState } from 'react'
import { useStore } from '../store'
import { REGIONS, ZONES, offsetMinutes } from './worldzones'
import './worldclocks.css'

/**
 * Every country's clock, from the World Clock panel's "View all".
 *
 * The search matches country, city and region, so "japan", "tokyo" and "asia"
 * all find Tokyo. Each row says how far ahead or behind your own time it is,
 * and whether it is already tomorrow or still yesterday there, which is the
 * question a clock list is usually opened to answer.
 */

function difference(mins: number): string {
  if (mins === 0) return 'Current time'
  const sign = mins > 0 ? '+' : '−'
  const m = Math.abs(mins)
  const h = Math.floor(m / 60)
  const r = m % 60
  return `${sign}${h}${r ? `:${String(r).padStart(2, '0')}` : ''} h`
}

export function WorldClocks() {
  const open = useStore((s) => s.clocksOpen)
  const [query, setQuery] = useState('')
  const [region, setRegion] = useState<string | null>(null)
  const [now, setNow] = useState(() => new Date())

  useEffect(() => {
    if (!open) return
    setNow(new Date())
    // Ticks on the minute: the list shows hours and minutes, not seconds.
    let id = 0
    const arm = () => {
      id = window.setTimeout(() => {
        setNow(new Date())
        arm()
      }, 60000 - (Date.now() % 60000) + 20)
    }
    arm()
    return () => window.clearTimeout(id)
  }, [open])

  const here = useMemo(() => offsetMinutes(undefined, now), [now])
  const today = now.toLocaleDateString('en-CA')

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return ZONES.filter(
      (z) =>
        (!region || z.region === region) &&
        (!q || z.country.toLowerCase().includes(q) || z.city.toLowerCase().includes(q) || z.region.toLowerCase().includes(q)),
    )
  }, [query, region])

  if (!open) return null
  const close = () => useStore.getState().setClocksOpen(false)
  const countries = new Set(ZONES.map((z) => z.country)).size

  return (
    <div
      className="ov-veil"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') close()
      }}
    >
      <section className="am wc" role="dialog" aria-modal="true" aria-label="World clocks">
        <header className="am-head">
          <span className="am-bar" />
          <h2>World Clock</h2>
          <span className="am-count">
            {shown.length} of {ZONES.length} clocks · {countries} countries
          </span>
          <form className="am-search wc-search" onSubmit={(e) => e.preventDefault()}>
            <span aria-hidden="true">&gt;</span>
            <input
              autoFocus
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search a country or city"
              aria-label="Search clocks"
              spellCheck={false}
              autoComplete="off"
              maxLength={40}
            />
          </form>
          <button type="button" className="am-close" onClick={close} aria-label="Close" title="Close (Esc)">
            ×
          </button>
        </header>

        <nav className="wc-regions" aria-label="Regions">
          {[null, ...REGIONS].map((r) => (
            <button key={r ?? 'all'} type="button" data-on={region === r ? '1' : '0'} onClick={() => setRegion(r)}>
              {r ?? 'All'}
            </button>
          ))}
        </nav>

        <div className="am-body wc-body">
          {shown.length === 0 ? (
            <p className="am-note">No country or city matches “{query}”.</p>
          ) : (
            <ul className="wc-grid">
              {shown.map((z) => {
                const date = now.toLocaleDateString('en-CA', { timeZone: z.zone })
                const day = date > today ? 'Tomorrow' : date < today ? 'Yesterday' : 'Today'
                const hour = Number(now.toLocaleString('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: z.zone }))
                return (
                  <li key={`${z.country}/${z.city}`} className="wc-row" data-night={hour < 6 || hour >= 19 ? '1' : '0'}>
                    <span className="wc-place">
                      <b>{z.city}</b>
                      <span>{z.country}</span>
                    </span>
                    <span className="wc-time">
                      <b>{now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: z.zone })}</b>
                      <span>
                        {day} · {difference(offsetMinutes(z.zone, now) - here)}
                      </span>
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        <footer className="am-foot">
          <span>Times update every minute · daylight saving included</span>
          <span>Esc to close</span>
        </footer>
      </section>
    </div>
  )
}
